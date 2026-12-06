use std::{collections::BTreeMap, path::Path, time::Duration};

use provider::Error;
use reqwest::{Client, Method, Response, StatusCode};
use serde::Deserialize;

const BASE: &str = "http://docker/v1.44";
const OWNER: &str = "io.spitzli.provider";
const RESOURCE: &str = "io.spitzli.app";
const OPERATION: &str = "io.spitzli.operation";
const GENERATION: &str = "io.spitzli.generation";

#[derive(Clone)]
pub struct Engine {
    client: Client,
    owner: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Inspection {
    id: String,
    config: Config,
    state: State,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Config {
    labels: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct State {
    running: bool,
    health: Option<Health>,
    status: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Health {
    status: String,
}

pub struct Container {
    id: String,
    pub generation: u32,
    pub operation: i64,
    pub ready: bool,
    pub running: bool,
    pub exited: bool,
}

impl Engine {
    pub fn new(socket: &str, owner: String) -> anyhow::Result<Self> {
        anyhow::ensure!(
            Path::new(socket).is_absolute(),
            "Docker socket must be an absolute path"
        );
        let client = Client::builder()
            .unix_socket(socket.to_owned())
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(5))
            .build()?;
        Ok(Self { client, owner })
    }

    pub fn name(&self, resource: i64) -> String {
        format!("spitzli-{}-{resource}", self.owner)
    }

    pub async fn ping(&self) -> Result<(), Error> {
        accepted(self.request(Method::GET, "/_ping").await?)
    }

    pub async fn inspect(&self, resource: i64) -> Result<Option<Container>, Error> {
        let path = format!("/containers/{}/json", self.name(resource));
        let reply = self.request(Method::GET, &path).await?;
        if reply.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let info: Inspection = reply
            .error_for_status()
            .map_err(|_| Error::Unavailable)?
            .json()
            .await
            .map_err(|_| Error::Unavailable)?;
        let labels = info.config.labels.ok_or(Error::Invalid)?;
        if labels.get(OWNER) != Some(&self.owner)
            || labels
                .get(RESOURCE)
                .and_then(|value| wire::id::parse(value))
                != Some(resource)
            || info.id.len() != 64
            || !info.id.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(Error::Invalid);
        }
        let generation = labels
            .get(GENERATION)
            .and_then(|value| value.parse::<u32>().ok())
            .filter(|value| *value > 0)
            .ok_or(Error::Invalid)?;
        let operation = labels
            .get(OPERATION)
            .and_then(|value| wire::id::parse(value))
            .ok_or(Error::Invalid)?;
        let ready = info.state.running
            && info.state.status == "running"
            && info
                .state
                .health
                .is_none_or(|health| health.status == "healthy");
        Ok(Some(Container {
            id: info.id,
            generation,
            operation,
            ready,
            running: info.state.running,
            exited: info.state.status == "exited" || info.state.status == "dead",
        }))
    }

    pub async fn has_image(&self, image: &str) -> Result<bool, Error> {
        let path = format!("/images/{image}/json");
        let reply = self.request(Method::GET, &path).await?;
        if reply.status() == StatusCode::NOT_FOUND {
            return Ok(false);
        }
        accepted(reply)?;
        Ok(true)
    }

    pub async fn pull_image(&self, image: &str) -> Result<(), Error> {
        let mut url =
            reqwest::Url::parse(&format!("{BASE}/images/create")).map_err(|_| Error::Invalid)?;
        url.query_pairs_mut().append_pair("fromImage", image);
        let mut pull = self
            .client
            .post(url)
            .timeout(Duration::from_secs(60))
            .send()
            .await
            .and_then(Response::error_for_status)
            .map_err(|_| Error::Unavailable)?;
        while pull
            .chunk()
            .await
            .map_err(|_| Error::Unavailable)?
            .is_some()
        {}
        // Docker can report a failed pull within a successful streaming HTTP response.
        if self.has_image(image).await? {
            Ok(())
        } else {
            Err(Error::Unavailable)
        }
    }

    pub async fn create(
        &self,
        resource: i64,
        operation: i64,
        generation: u32,
        image: &str,
    ) -> Result<(), Error> {
        let url = format!("{BASE}/containers/create?name={}", self.name(resource));
        let labels = BTreeMap::from([
            (OWNER, self.owner.clone()),
            (RESOURCE, resource.to_string()),
            (OPERATION, operation.to_string()),
            (GENERATION, generation.to_string()),
        ]);
        let config = serde_json::json!({
            "Image": image,
            "Labels": labels,
            "HostConfig": {
                "NetworkMode": "none",
                "RestartPolicy": { "Name": "unless-stopped" },
                "CapDrop": ["ALL"],
                "SecurityOpt": ["no-new-privileges"],
                "Memory": 268435456,
                "NanoCpus": 500000000,
                "PidsLimit": 64,
                "LogConfig": { "Type": "local", "Config": { "max-size": "10m", "max-file": "2" } }
            }
        });
        let response = self
            .client
            .post(url)
            .json(&config)
            .send()
            .await
            .map_err(|_| Error::Unavailable)?;
        accepted(response)
    }

    pub async fn start(&self, container: &Container) -> Result<(), Error> {
        let path = format!("/containers/{}/start", container.id);
        let reply = self.request(Method::POST, &path).await?;
        if reply.status() == StatusCode::NOT_MODIFIED {
            return Ok(());
        }
        accepted(reply)
    }

    pub async fn remove(&self, container: &Container) -> Result<(), Error> {
        let path = format!("/containers/{}?force=true&v=true", container.id);
        let reply = self.request(Method::DELETE, &path).await?;
        if reply.status() == StatusCode::NOT_FOUND {
            return Ok(());
        }
        accepted(reply)
    }

    async fn request(&self, verb: Method, path: &str) -> Result<Response, Error> {
        self.client
            .request(verb, format!("{BASE}{path}"))
            .send()
            .await
            .map_err(|_| Error::Unavailable)
    }
}

fn accepted(reply: Response) -> Result<(), Error> {
    if reply.status().is_success() {
        Ok(())
    } else {
        Err(Error::Unavailable)
    }
}
