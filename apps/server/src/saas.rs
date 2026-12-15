//! Approved tenant bundles are sent only to an installation-local reconciler.
use std::{
    collections::BTreeMap,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use provider::registry::PluginManifest;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use spitzli_postgres::saas::Queue;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Engine {
    Helm,
    Compose,
    Iac,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    engine: Engine,
    artifact: PathBuf,
    sha256: String,
    endpoint: url::Url,
    token_file: PathBuf,
    #[serde(default)]
    plugins: BTreeMap<String, PathBuf>,
}

#[derive(Serialize)]
pub struct Plan {
    engine: Engine,
    sha256: String,
    plugins: BTreeMap<String, String>,
    #[serde(skip)]
    bundle: Vec<u8>,
    #[serde(skip)]
    token_file: PathBuf,
    #[serde(skip)]
    endpoint: url::Url,
}

fn read(path: &Path, limit: u64) -> anyhow::Result<Vec<u8>> {
    let file = File::open(path).with_context(|| format!("open SaaS input {}", path.display()))?;
    ensure!(
        file.metadata()?.is_file(),
        "expected regular SaaS input file"
    );
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    ensure!(
        !bytes.is_empty() && bytes.len() as u64 <= limit,
        "invalid SaaS input size"
    );
    Ok(bytes)
}

impl Settings {
    pub fn load(&self, root: &Path, config: &crate::config::Config) -> anyhow::Result<Plan> {
        ensure!(
            config.organization_only && config.organization_onboarding_token_file.is_some(),
            "SaaS requires private organization onboarding"
        );
        let local = match self.endpoint.host() {
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            _ => false,
        };
        ensure!(
            local
                && self.endpoint.scheme() == "http"
                && self.endpoint.path() == "/"
                && self.endpoint.username().is_empty()
                && self.endpoint.password().is_none()
                && self.endpoint.query().is_none()
                && self.endpoint.fragment().is_none()
                && self.endpoint.port().is_some_and(|port| port > 0),
            "SaaS reconciler needs a loopback HTTP origin with an explicit port"
        );
        let bundle = read(&root.join(&self.artifact), 16 * 1024 * 1024)?;
        ensure!(
            hex::encode(Sha256::digest(&bundle)) == self.sha256,
            "SaaS bundle digest mismatch"
        );
        let mut plugins = BTreeMap::new();
        for (id, path) in self.plugins.iter().map(|(id, p)| (id, root.join(p))).chain(
            config
                .identity_plugins
                .iter()
                .map(|(id, p)| (id, p.manifest.clone())),
        ) {
            ensure!(
                !id.is_empty()
                    && id.len() <= 128
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_')),
                "invalid SaaS plugin ID"
            );
            let bytes = read(&path, 65536)?;
            let manifest: PluginManifest =
                yaml_serde::from_slice(&bytes).context("invalid SaaS plugin manifest")?;
            ensure!(
                manifest.saas == Some(true),
                "plugin {id} must declare saas: true"
            );
            ensure!(
                plugins
                    .insert(id.clone(), hex::encode(Sha256::digest(bytes)))
                    .is_none(),
                "duplicate SaaS installation {id}"
            );
        }
        for files in config.extension.iter().chain(&config.extensions) {
            let ext = server::extension::validate(&files.manifest, &files.descriptors)?;
            ensure!(
                ext.supports_saas(),
                "extension {} must declare saas: true",
                ext.namespace()
            );
            ensure!(
                plugins
                    .insert(ext.namespace().to_owned(), ext.manifest_sha256().to_owned())
                    .is_none(),
                "duplicate SaaS installation"
            );
        }
        Ok(Plan {
            engine: self.engine,
            sha256: self.sha256.clone(),
            plugins,
            bundle,
            token_file: root.join(&self.token_file),
            endpoint: self.endpoint.clone(),
        })
    }
}

impl Plan {
    pub fn pin(&self) -> String {
        hex::encode(Sha256::digest(
            serde_json::to_vec(self).expect("serializable SaaS plan"),
        ))
    }

    pub async fn run(self, once: bool) -> anyhow::Result<()> {
        let token = crate::identity_plugins::credential(&self.token_file)?;
        ensure!(
            token.len() >= 32 && token.bytes().all(|b| b.is_ascii_graphic()),
            "invalid SaaS worker token"
        );
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()?;
        let queue = Queue::open(&std::env::var("CLOUD_WORKER_DSN")?).await?;
        let pin = self.pin();
        let artifact = STANDARD.encode(&self.bundle);
        let shutdown = crate::process_shutdown()?;
        tokio::pin!(shutdown);
        loop {
            if let Some(job) = queue.claim(&pin).await? {
                let target = self
                    .endpoint
                    .join(&format!("v1/installations/{}", job.organization))?;
                let key = format!("{}-{pin}", job.organization);
                let request = serde_json::json!({
                    "tenant": job,
                    "plan": self,
                    "pin": pin,
                    "artifact": artifact,
                });
                let result = client
                    .put(target)
                    .bearer_auth(&token)
                    .header("x-request-id", &job.request_id)
                    .header("idempotency-key", &key)
                    .json(&request)
                    .send()
                    .await;
                let outcome = match result {
                    Ok(response)
                        if response.status() == 200
                            && response
                                .headers()
                                .get("x-spitzli-ready")
                                .and_then(|v| v.to_str().ok())
                                == Some(key.as_str()) =>
                    {
                        "ready"
                    }
                    Ok(response)
                        if response.status().is_client_error()
                            && !matches!(response.status().as_u16(), 408 | 429) =>
                    {
                        "paused"
                    }
                    _ => "queued",
                };
                queue.finish(&job, outcome).await?;
                tracing::info!(
                    organization = job.organization,
                    request_id = job.request_id,
                    attempt = job.attempt,
                    plan = pin,
                    outcome,
                    "SaaS provisioning attempt"
                );
            }
            if once {
                return Ok(());
            }
            tokio::select! {
                _ = &mut shutdown => return Ok(()),
                _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            }
        }
    }
}
