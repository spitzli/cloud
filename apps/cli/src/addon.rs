//! Operator commands only. Neither release metadata nor plugin input selects a
//! network origin, a credential file, or an executable.
use std::{env, fs::File, io::Read, path::PathBuf};

use anyhow::{Context, Result, ensure};
use clap::{Args, Subcommand};
use reqwest::{Client, Method, StatusCode};
use serde_json::{Value, json};
use spitzli_cloud_sdk::origin;
use url::{Host, Url};

use crate::{auth, output, resource_id};

const CONTROL: &str = "/v1/operator/plugin-control";
const MAX_BODY: usize = 128 * 1024;
const MAX_RESPONSE: usize = 4 * 1024 * 1024;

impl output::Human for Value {}

#[derive(Subcommand)]
pub enum Command {
    /// List approved installations from SPITZLI_OPERATOR_ORIGIN.
    List,
    /// Read the installation's release, grants, actions and JSON schemas.
    Describe {
        #[arg(value_parser = resource_id)]
        id: String,
    },
    /// Invoke an active, granted action from the operator catalog.
    Run {
        #[arg(value_parser = resource_id)]
        id: String,
        action: String,
        #[command(flatten)]
        request: Request,
    },
    /// Manage an installation. Changes require a fresh operator step-up file.
    Manage {
        #[arg(value_parser = resource_id)]
        id: String,
        #[arg(value_parser = ["install", "activate", "disable", "uninstall", "configure", "upgrade", "bind", "diagnostics"])]
        method: String,
        #[command(flatten)]
        request: Request,
    },
    /// Query the standalone Stripe test plugin on loopback. Omit ACTION for its schemas.
    Stripe {
        action: Option<String>,
        #[arg(long, requires = "action")]
        input: Option<PathBuf>,
        #[arg(long, requires = "action")]
        confirm: bool,
    },
}

#[derive(Args)]
pub struct Request {
    /// JSON object file with action input or lifecycle fields.
    #[arg(long)]
    input: Option<PathBuf>,
    /// Expected installation revision. Required on writes.
    #[arg(long)]
    revision: Option<u64>,
    /// Unique 32-character lowercase hex ID. Required on writes. Reuse only for exact retries.
    #[arg(long)]
    operation_id: Option<String>,
    /// Explicitly allow a write.
    #[arg(long)]
    confirm: bool,
}

fn payload(path: Option<PathBuf>) -> Result<Value> {
    let Some(path) = path else {
        return Ok(json!({}));
    };
    let file = File::open(path)?;
    ensure!(
        file.metadata()?.is_file(),
        "expected a regular JSON input file"
    );
    let mut bytes = vec![];
    file.take(MAX_BODY as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= MAX_BODY, "addon input is too large");
    let value: Value = serde_json::from_slice(&bytes).context("invalid JSON input")?;
    ensure!(value.is_object(), "expected a JSON object");
    Ok(value)
}

fn credential(key: &str) -> Result<String> {
    let path = PathBuf::from(env::var_os(key).with_context(|| format!("set {key}"))?);
    let token = auth::read_operator_token(&path)?;
    spitzli_cloud_sdk::Client::bearer(&token)?;
    Ok(token)
}

struct Api {
    base: Url,
    token: String,
    client: Client,
}

impl Api {
    fn from_env(stripe: bool, ca: Option<&[u8]>) -> Result<Self> {
        let (key, file) = if stripe {
            (
                "SPITZLI_STRIPE_ORIGIN",
                "SPITZLI_STRIPE_OPERATOR_TOKEN_FILE",
            )
        } else {
            ("SPITZLI_OPERATOR_ORIGIN", "SPITZLI_OPERATOR_TOKEN_FILE")
        };
        let base = origin(&env::var(key).with_context(|| format!("set {key}"))?)?;
        if stripe {
            ensure!(
                matches!(base.host(), Some(Host::Ipv4(ip)) if ip.is_loopback())
                    || matches!(base.host(), Some(Host::Ipv6(ip)) if ip.is_loopback()),
                "the private Stripe listener must use a loopback IP"
            );
        }
        let mut builder = Client::builder()
            .no_proxy()
            .connect_timeout(spitzli_cloud_sdk::CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none());
        if let Some(pem) = ca {
            ensure!(base.scheme() == "https", "--ca-file requires HTTPS");
            builder = builder.add_root_certificate(reqwest::Certificate::from_pem(pem)?);
        }
        Ok(Self {
            base,
            token: credential(file)?,
            client: builder.build()?,
        })
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        elevated: bool,
    ) -> Result<Value> {
        let mut url = self.base.clone();
        url.set_path(path);
        let mut req = self.client.request(method, url).bearer_auth(&self.token);
        if elevated {
            let mut proof = reqwest::header::HeaderValue::from_str(&credential(
                "SPITZLI_OPERATOR_STEP_UP_FILE",
            )?)?;
            proof.set_sensitive(true);
            req = req.header("x-spitzli-step-up", proof);
        }
        if let Some(body) = body {
            let bytes = serde_json::to_vec(&body)?;
            ensure!(bytes.len() <= MAX_BODY, "addon request is too large");
            req = req.header("content-type", "application/json").body(bytes);
        }
        let mut reply = req
            .send()
            .await
            .context("failed to contact plugin endpoint")?;
        if let Some(id) = reply
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
        {
            eprintln!("Request ID: {}", output::clean(id));
        }
        ensure!(
            reply.status().is_success(),
            "plugin endpoint returned HTTP {}",
            reply.status().as_u16()
        );
        if reply.status() == StatusCode::NO_CONTENT {
            return Ok(json!({"ok":true}));
        }
        let mut bytes = vec![];
        while let Some(chunk) = reply.chunk().await? {
            ensure!(
                bytes.len() + chunk.len() <= MAX_RESPONSE,
                "addon response is too large"
            );
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).context("invalid plugin response")
    }

    async fn catalog(&self) -> Result<Vec<Value>> {
        let mut result = self
            .send(Method::GET, &format!("{CONTROL}/catalog"), None, false)
            .await?;
        let items = result
            .get_mut("items")
            .and_then(Value::as_array_mut)
            .context("invalid plugin catalog")?;
        let mut ids = std::collections::BTreeSet::new();
        for row in items.iter() {
            let id = row["id"].as_str().context("missing installation ID")?;
            ensure!(
                resource_id(id).is_ok() && ids.insert(id),
                "invalid or duplicate installation ID"
            );
            ensure!(
                row["revision"].is_u64()
                    && row["plugin"].is_string()
                    && row["state"].is_string()
                    && row["version"].is_string()
                    && row["scope"].is_object(),
                "invalid plugin installation"
            );
        }
        Ok(std::mem::take(items))
    }

    async fn stripe(
        &self,
        action: Option<String>,
        input: Option<PathBuf>,
        confirm: bool,
    ) -> Result<Value> {
        let mut catalog = self
            .send(Method::GET, "/billing/describe", None, false)
            .await?;
        ensure!(
            catalog["version"] == 1 && catalog["environment"] == "test",
            "expected the Stripe v1 test endpoint"
        );
        // Stripe's management API is separate from billing transactions and OAuth.
        let actions = catalog
            .get_mut("actions")
            .and_then(Value::as_object_mut)
            .context("missing Stripe actions")?;
        actions.retain(|name, schema| stripe_route(name).is_some() && schema.is_object());
        let Some(name) = action else {
            return Ok(catalog);
        };
        ensure!(
            actions.contains_key(&name),
            "Stripe operator action unavailable"
        );
        let (method, path) = stripe_route(&name).context("unsupported Stripe action")?;
        let body = if method == Method::GET {
            ensure!(input.is_none(), "read actions take no input");
            None
        } else {
            ensure!(
                confirm && input.is_some(),
                "Stripe changes require --confirm and --input"
            );
            Some(payload(input)?)
        };
        self.send(method, path, body, false).await
    }
}

fn stripe_route(name: &str) -> Option<(Method, &'static str)> {
    Some(match name {
        "status" => (Method::GET, "/billing/status"),
        "products_list" => (Method::GET, "/billing/products"),
        "products_create" => (Method::POST, "/billing/products"),
        "configuration_get" => (Method::GET, "/billing/configuration"),
        "configuration_replace" => (Method::PUT, "/billing/configuration"),
        "settings" => (Method::POST, "/billing/settings"),
        _ => return None,
    })
}

fn installation<'a>(items: &'a [Value], id: &str) -> Result<&'a Value> {
    items
        .iter()
        .find(|row| row["id"] == id)
        .context("unknown installation")
}

fn action_write(row: &Value, name: &str) -> Result<bool> {
    ensure!(
        row["state"] == "active" && row["callable"] == true,
        "installation unavailable"
    );
    let mut matching = row["actions"]
        .as_array()
        .context("missing actions")?
        .iter()
        .filter(|a| a["name"] == name);
    let action = matching.next().context("unknown action")?;
    ensure!(matching.next().is_none(), "duplicate action");
    let permission = action["permission"]
        .as_str()
        .filter(|p| !p.is_empty())
        .context("missing permission")?;
    ensure!(
        row["grants"]
            .as_array()
            .is_some_and(|grants| grants.iter().any(|g| g == permission)),
        "action not granted"
    );
    action["write"]
        .as_bool()
        .context("missing write declaration")
}

impl Request {
    fn body(self, row: &Value, action: Option<&str>, write: bool) -> Result<Value> {
        if write {
            ensure!(
                self.confirm && self.operation_id.is_some() && self.revision.is_some(),
                "writes require --confirm, --revision and --operation-id"
            );
        }
        let current = row["revision"].as_u64().context("missing revision")?;
        let revision = self.revision.unwrap_or(current);
        // Lifecycle retries must carry the original revision so Core can match
        // a completed operation before checking the new installation state.
        ensure!(
            revision == current || (action.is_none() && write),
            "installation revision changed"
        );
        let operation = match self.operation_id {
            Some(id) => {
                ensure!(
                    id.len() == 32
                        && id
                            .bytes()
                            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f')),
                    "expected 32 lowercase hex characters"
                );
                id
            }
            None => {
                let mut bytes = [0u8; 16];
                getrandom::fill(&mut bytes)
                    .map_err(|_| anyhow::anyhow!("secure random source unavailable"))?;
                format!("{:032x}", u128::from_be_bytes(bytes))
            }
        };
        let input = payload(self.input)?;
        let mut body = if let Some(action) = action {
            json!({"action":action,"input":input})
        } else {
            ensure!(
                ["method", "revision", "operationId"]
                    .iter()
                    .all(|key| input.get(key).is_none()),
                "reserved plugin request field"
            );
            input
        };
        body["revision"] = json!(revision);
        body["operationId"] = json!(operation);
        Ok(body)
    }
}

impl Command {
    pub async fn run(self, ca: Option<&[u8]>) -> Result<Value> {
        let stripe = matches!(self, Self::Stripe { .. });
        let api = Api::from_env(stripe, ca)?;
        // The standalone Stripe plugin versions its own endpoint.
        if !stripe {
            crate::protocol::check(&api.client, api.base.as_str()).await?;
        }
        let (id, method, action, request) = match self {
            Self::Stripe {
                action,
                input,
                confirm,
            } => return api.stripe(action, input, confirm).await,
            Self::List => {
                let items = api
                    .catalog()
                    .await?
                    .into_iter()
                    .map(|row| {
                        json!({
                            "id":row["id"], "plugin":row["plugin"], "revision":row["revision"],
                            "scope":row["scope"], "state":row["state"], "version":row["version"]
                        })
                    })
                    .collect::<Vec<_>>();
                return Ok(json!({"items":items}));
            }
            Self::Describe { id } => return Ok(installation(&api.catalog().await?, &id)?.clone()),
            Self::Run {
                id,
                action,
                request,
            } => (id, "invoke".to_owned(), Some(action), request),
            Self::Manage {
                id,
                method,
                request,
            } => (id, method, None, request),
        };
        let items = api.catalog().await?;
        let row = installation(&items, &id)?;
        let elevated = action.is_none() && method != "diagnostics";
        let write = match &action {
            Some(name) => action_write(row, name)?,
            None => elevated,
        };
        let body = request.body(row, action.as_deref(), write)?;
        let reply = api
            .send(
                Method::POST,
                &format!("{CONTROL}/{id}/{method}"),
                Some(body),
                elevated,
            )
            .await?;
        ensure!(
            reply["revision"].is_u64() && reply.get("result").is_some(),
            "invalid plugin control response"
        );
        Ok(reply)
    }
}
