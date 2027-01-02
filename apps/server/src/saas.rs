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
use serde::Deserialize;
use server::transport::saas::{Engine, Specification};
use sha2::{Digest, Sha256};
use spitzli_postgres::saas::Queue;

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

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Runner {
    pub(crate) token_file: PathBuf,
    pub(crate) endpoint: url::Url,
}

pub struct Plan {
    pub spec: Specification,
    pub bundle: Vec<u8>,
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

impl Runner {
    fn resolve(&mut self, root: &Path) -> anyhow::Result<()> {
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
        self.token_file = root.join(&self.token_file);
        Ok(())
    }
}

pub fn prepare(config: &mut crate::config::Config, root: &Path) -> anyhow::Result<()> {
    let seed = config.saas.take();
    if let Some(settings) = &seed {
        ensure!(
            config
                .saas_runners
                .insert(
                    "default".into(),
                    Runner {
                        endpoint: settings.endpoint.clone(),
                        token_file: settings.token_file.clone()
                    }
                )
                .is_none(),
            "duplicate default SaaS runner"
        );
        for (id, path) in &settings.plugins {
            ensure!(
                config
                    .saas_plugins
                    .insert(id.clone(), path.clone())
                    .is_none(),
                "duplicate SaaS plugin"
            );
        }
    }
    if config.saas_runners.is_empty() && config.saas_plugins.is_empty() {
        return Ok(());
    }
    ensure!(
        config.organization_only
            && config.organization_onboarding_token_file.is_some()
            && !config.saas_runners.is_empty(),
        "SaaS requires private organization onboarding and a runner"
    );
    for (name, runner) in &mut config.saas_runners {
        ensure!(
            spitzli_storage::installation_config::mail_reference(name),
            "invalid runner ID"
        );
        runner.resolve(root)?;
        config.saas_catalog.runners.insert(name.clone());
    }
    let mut plugins = BTreeMap::new();
    for (id, path) in config
        .saas_plugins
        .iter()
        .map(|(id, p)| (id, root.join(p)))
        .chain(
            config
                .identity_plugins
                .iter()
                .map(|(id, p)| (id, p.manifest.clone())),
        )
    {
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
        manifest.check_host(&provider::registry::HostVersions::current())?;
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

    for id in config.saas_plugins.keys() {
        config
            .saas_catalog
            .optional
            .insert(id.clone(), plugins.remove(id).context("missing plugin")?);
    }
    config.saas_catalog.required = plugins;
    if let Some(settings) = seed {
        let bundle = read(&root.join(&settings.artifact), 16 * 1024 * 1024)?;
        ensure!(
            hex::encode(Sha256::digest(&bundle)) == settings.sha256,
            "SaaS bundle digest mismatch"
        );
        let mut plugins = config.saas_catalog.required.clone();
        for id in settings.plugins.keys() {
            plugins.insert(id.clone(), config.saas_catalog.optional[id].clone());
        }
        let spec = Specification {
            engine: settings.engine,
            sha256: settings.sha256,
            plugins,
            runner: None,
        };
        config.saas_catalog.fallback = Some(spec.pin());
        config.saas_catalog.fallback_spec = Some(spec.clone());
        config.saas_plan = Some(Plan { spec, bundle });
    }
    Ok(())
}

pub async fn run(config: crate::config::Config, once: bool) -> anyhow::Result<()> {
    ensure!(!config.saas_runners.is_empty(), "configure SaaS runners");
    let runners: Vec<_> = config.saas_catalog.runners.iter().cloned().collect();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()?;
    let queue = Queue::open(&std::env::var("CLOUD_WORKER_DSN")?).await?;

    let shutdown = crate::process_shutdown()?;
    tokio::pin!(shutdown);
    loop {
        let due = queue
            .due_plan(&runners)
            .await?
            .map(|(pin, value, bundle)| -> anyhow::Result<Plan> {
                let spec: Specification = serde_json::from_value(value)?;
                ensure!(
                    spec.pin() == pin && hex::encode(Sha256::digest(&bundle)) == spec.sha256,
                    "invalid stored SaaS plan"
                );
                Ok(Plan { spec, bundle })
            })
            .transpose()?;
        if let Some(plan) = due.as_ref().or(config.saas_plan.as_ref()) {
            let pin = plan.spec.pin();
            let runner = &config.saas_runners[plan.spec.runner.as_deref().unwrap_or("default")];
            let token = crate::identity_plugins::credential(&runner.token_file)?;
            ensure!(
                token.len() >= 32 && token.bytes().all(|b| b.is_ascii_graphic()),
                "invalid SaaS worker token"
            );
            if let Some(job) = queue.claim(&pin).await? {
                let artifact = STANDARD.encode(&plan.bundle);
                let target = runner
                    .endpoint
                    .join(&format!("v1/installations/{}", job.organization))?;
                let key = format!("{}-{pin}", job.organization);
                let request = serde_json::json!({
                    "tenant": job,
                    "plan": plan.spec,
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
