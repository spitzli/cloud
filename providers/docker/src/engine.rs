use std::{collections::BTreeMap, path::Path, time::Duration};

use provider::{Error, LOG_FOLLOW_TIMEOUT, LOG_MESSAGE_LIMIT, LogStream};
use reqwest::{Client, Method, Response, StatusCode};
use serde::Deserialize;
use wire::private::{LogChannel, RuntimeLogRecord};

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
    tty: bool,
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
    tty: bool,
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
            tty: info.config.tty,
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

    pub fn logs(&self, container: &Container, tail: u32, follow: bool) -> Result<LogStream, Error> {
        if container.tty {
            return Err(Error::Unavailable);
        }
        let url = format!(
            "{BASE}/containers/{}/logs?stdout=true&stderr=true&timestamps=true&follow={follow}&tail={tail}",
            container.id
        );
        let timeout = if follow {
            LOG_FOLLOW_TIMEOUT
        } else {
            Duration::from_secs(5)
        };
        // Docker can hold the HTTP headers until a quiet container writes its first log.
        let request = self.client.get(url).timeout(timeout);
        Ok(Box::pin(log_records(request)))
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

// Docker's non-TTY output uses an eight-byte header and a big-endian payload length.
fn log_records(
    request: reqwest::RequestBuilder,
) -> impl futures_util::Stream<Item = Result<RuntimeLogRecord, Error>> {
    async_stream::try_stream! {
        let mut response = request.send().await.and_then(Response::error_for_status)
            .map_err(|_| Error::Unavailable)?;
        let mut frame = LogFrame::default();
        while let Some(chunk) = response.chunk().await.map_err(|_| Error::Unavailable)? {
            let mut input = chunk.as_ref();
            while !input.is_empty() {
                if let Some(record) = frame.read(&mut input)? {
                    yield record;
                }
            }
        }
        if frame.header_len != 0 {
            Err(Error::Unavailable)?;
        }
    }
}

#[derive(Default)]
struct LogFrame {
    header: [u8; 8],
    header_len: usize,
    remaining: usize,
    truncated: bool,
    payload: Vec<u8>,
}

impl LogFrame {
    fn read(&mut self, input: &mut &[u8]) -> Result<Option<RuntimeLogRecord>, Error> {
        if self.header_len < self.header.len() {
            let count = (self.header.len() - self.header_len).min(input.len());
            self.header[self.header_len..self.header_len + count].copy_from_slice(&input[..count]);
            self.header_len += count;
            *input = &input[count..];
            if self.header_len < self.header.len() {
                return Ok(None);
            }
            if !matches!(self.header[0], 1 | 2) || self.header[1..4] != [0; 3] {
                return Err(Error::Unavailable);
            }
            self.remaining =
                u32::from_be_bytes(self.header[4..8].try_into().expect("fixed frame header"))
                    as usize;
            if self.remaining > 256 * 1024 {
                return Err(Error::Unavailable);
            }
            self.truncated = self.remaining > LOG_MESSAGE_LIMIT + 40;
        }
        let count = self.remaining.min(input.len());
        let keep = count.min(LOG_MESSAGE_LIMIT + 40 - self.payload.len());
        self.payload.extend_from_slice(&input[..keep]);
        *input = &input[count..];
        self.remaining -= count;
        if self.remaining != 0 {
            return Ok(None);
        }

        self.header_len = 0;
        let payload = String::from_utf8_lossy(&self.payload);
        // The timestamp precedes the payload and is set by the Docker daemon.
        let (timestamp, message) = payload
            .split_once(' ')
            .filter(|(timestamp, _)| {
                timestamp.len() <= 40
                    && timestamp.ends_with('Z')
                    && timestamp
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'-' | b':' | b'T' | b'Z' | b'.'))
            })
            .ok_or(Error::Unavailable)?;
        let message = message.strip_suffix('\n').unwrap_or(message);
        let record = RuntimeLogRecord {
            source: "app".into(),
            timestamp: Some(timestamp.to_owned()),
            channel: if self.header[0] == 1 {
                LogChannel::Stdout
            } else {
                LogChannel::Stderr
            } as i32,
            message: message[..message.floor_char_boundary(LOG_MESSAGE_LIMIT)].to_owned(),
            truncated: self.truncated || message.len() > LOG_MESSAGE_LIMIT,
        };
        self.payload.clear();
        Ok(Some(record))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_frames_can_span_chunks_and_bound_lossy_output() {
        let header = [2, 0, 0, 0];
        let mut payload = b"2026-12-06T08:54:01.123456789Z ".to_vec();
        payload.extend(std::iter::repeat_n(0xff, LOG_MESSAGE_LIMIT + 50));

        let mut wire = header.to_vec();
        wire.extend(u32::try_from(payload.len()).unwrap().to_be_bytes());
        wire.extend(payload);

        let mut frame = LogFrame::default();
        for chunk in wire[..wire.len() - 1].chunks(7) {
            assert!(frame.read(&mut &*chunk).unwrap().is_none());
        }
        let record = frame.read(&mut &wire[wire.len() - 1..]).unwrap().unwrap();
        assert_eq!(record.channel, LogChannel::Stderr as i32);
        assert_eq!(
            record.timestamp.as_deref(),
            Some("2026-12-06T08:54:01.123456789Z")
        );
        assert!(record.truncated);
        assert!(record.message.len() <= LOG_MESSAGE_LIMIT);
        assert!(record.message.chars().all(|value| value == '\u{fffd}'));
    }
}
