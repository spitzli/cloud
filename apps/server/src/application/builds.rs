use std::{
    collections::{BTreeMap, VecDeque},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt};
use tracing::Instrument;
use wire::cloud::FailureCode;

use crate::{
    application::github_reports::{ReportConfig, ReportTarget},
    domain::{Build, Project},
    storage::postgres::{PostgresBuildQueue, PostgresStore},
};

mod git;

pub(crate) const MAX_ATTEMPTS: i32 = 3;
const BUILD_TIMEOUT: Duration = Duration::from_secs(400);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BuildConfig {
    pub builder: PathBuf,
    pub projects: BTreeMap<String, SourceConfig>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceConfig {
    pub repository: Option<PathBuf>,
    pub remote: Option<git::RemoteGit>,
    pub allowed_ref: String,
    pub publish_repository: String,
    pub deploy_repository: String,
    pub provider_instance: String,
    pub github_webhook: Option<WebhookConfig>,
    pub gitlab_webhook: Option<WebhookConfig>,
    pub github_reporting: Option<ReportConfig>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WebhookConfig {
    pub app: String,
    pub repository_id: u64,
    pub secret_file: PathBuf,
}

pub struct BuildSources {
    builder: PathBuf,
    projects: BTreeMap<i64, BuildSource>,
}

pub(crate) struct BuildSource {
    config: SourceConfig,
    fingerprint: String,
    webhook: Option<WebhookBinding>,
    github_reporting: Option<ReportTarget>,
}

pub(crate) struct WebhookBinding {
    pub(crate) integration: String,
    pub(crate) adapter: &'static str,
    fingerprint: String,
    pub(crate) settings: WebhookConfig,
    pub(crate) branch: String,
    pub(crate) repository_url: String,
}

impl BuildConfig {
    pub fn resolve_paths(&mut self, base: &Path) {
        self.builder = base.join(&self.builder);
        for source in self.projects.values_mut() {
            if let Some(repository) = &mut source.repository {
                *repository = base.join(&*repository);
            }
            if let Some(remote) = &mut source.remote {
                remote.resolve_paths(base);
            }
            if let Some(reporting) = &mut source.github_reporting {
                reporting.private_key_file = base.join(&reporting.private_key_file);
            }
            for webhook in [&mut source.github_webhook, &mut source.gitlab_webhook]
                .into_iter()
                .flatten()
            {
                webhook.secret_file = base.join(&webhook.secret_file);
            }
        }
    }

    pub fn validate(self) -> anyhow::Result<BuildSources> {
        anyhow::ensure!(
            !self.projects.is_empty(),
            "configure at least one local build project"
        );
        let mut projects = BTreeMap::new();
        for (project, mut config) in self.projects {
            anyhow::ensure!(
                config.repository.is_some() != config.remote.is_some(),
                "configure exactly one local repository or private HTTPS remote per project"
            );
            if let Some(remote) = &mut config.remote {
                remote.validate()?;
            }
            let id = wire::id::parse(&project)
                .ok_or_else(|| anyhow::anyhow!("invalid build project ID"))?;
            let publish = repository_parts(&config.publish_repository);
            let deploy = repository_parts(&config.deploy_repository);
            anyhow::ensure!(
                matches!(publish, Some(("localhost" | "127.0.0.1", Some(_), _)))
                    && deploy.is_some_and(|(host, port, path)| {
                        let explicit_registry = if matches!(host, "localhost" | "127.0.0.1") {
                            port.is_some()
                        } else {
                            host.contains('.') && url::Host::parse(host).is_ok()
                        };
                        explicit_registry && publish.is_some_and(|(_, _, publish)| publish == path)
                    }),
                "build publish requires a loopback registry and build deploy requires an explicit registry with the same repository path",
            );
            anyhow::ensure!(
                (1..=64).contains(&config.provider_instance.len())
                    && config
                        .provider_instance
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')),
                "invalid build target provider instance",
            );
            anyhow::ensure!(
                config.allowed_ref.starts_with("refs/heads/")
                    && config.allowed_ref.len() > "refs/heads/".len()
                    && config.allowed_ref.len() <= 255
                    && config
                        .allowed_ref
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric()
                            || matches!(byte, b'/' | b'.' | b'-' | b'_')),
                "build source requires a fully qualified local branch ref",
            );
            let mut intent = serde_json::to_vec(&(
                project,
                &self.builder,
                &config.repository,
                &config.allowed_ref,
                &config.publish_repository,
                &config.deploy_repository,
                &config.provider_instance,
            ))?;
            if let Some(remote) = &config.remote {
                intent.extend(serde_json::to_vec(remote)?);
            }
            let fingerprint = format!("{:x}", Sha256::digest(intent));
            anyhow::ensure!(
                config.github_webhook.is_none() || config.gitlab_webhook.is_none(),
                "configure at most one webhook per project source",
            );
            let hook = config
                .github_webhook
                .take()
                .map(|settings| ("github", settings))
                .or_else(|| {
                    config
                        .gitlab_webhook
                        .take()
                        .map(|settings| ("gitlab", settings))
                });
            let webhook = if let Some((adapter, settings)) = hook {
                anyhow::ensure!(
                    wire::id::parse(&settings.app).is_some() && settings.repository_id > 0,
                    "invalid webhook app or repository ID"
                );
                let remote = config
                    .remote
                    .as_ref()
                    .ok_or_else(|| anyhow::anyhow!("webhooks require a private HTTPS source"))?;
                let integration = if adapter == "github" {
                    // GitHub used a fixed integration key before the forge adapters.
                    "github".into()
                } else {
                    let identity = serde_json::to_vec(&(
                        adapter,
                        remote.url(),
                        settings.repository_id,
                        &settings.app,
                        &config.allowed_ref,
                    ))?;
                    format!("{adapter}-{}", hex::encode(&Sha256::digest(identity)[..16]))
                };
                let mapping = if adapter == "github" {
                    // Preserve the fingerprint of GitHub deliveries queued before migration 0015.
                    serde_json::to_vec(&(&fingerprint, &settings.app, settings.repository_id))?
                } else {
                    serde_json::to_vec(&(
                        &integration,
                        &fingerprint,
                        &settings.app,
                        settings.repository_id,
                    ))?
                };
                Some(WebhookBinding {
                    integration,
                    adapter,
                    fingerprint: format!("{:x}", Sha256::digest(mapping)),
                    settings,
                    branch: config.allowed_ref.clone(),
                    repository_url: remote.url().to_owned(),
                })
            } else {
                None
            };
            let github_reporting = config
                .github_reporting
                .take()
                .map(|reporting| {
                    let binding = webhook
                        .as_ref()
                        .filter(|binding| binding.adapter == "github")
                        .ok_or_else(|| {
                            anyhow::anyhow!("github_reporting requires github_webhook")
                        })?;
                    reporting.validate(
                        binding.settings.repository_id,
                        wire::id::parse(&binding.settings.app).expect("validated app ID"),
                        &binding.fingerprint,
                    )
                })
                .transpose()?;
            projects.insert(
                id,
                BuildSource {
                    config,
                    fingerprint,
                    webhook,
                    github_reporting,
                },
            );
        }
        Ok(BuildSources {
            builder: self.builder,
            projects,
        })
    }
}

fn repository_parts(repository: &str) -> Option<(&str, Option<u16>, &str)> {
    let (registry, path) = repository.split_once('/')?;
    let (host, port) = match registry.split_once(':') {
        Some((host, port)) => (
            host,
            Some(port.parse::<u16>().ok().filter(|port| *port != 0)?),
        ),
        None => (registry, None),
    };
    if path.contains(':')
        || !path.split('/').all(|segment| {
            segment
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
        })
        || !provider::validate_image(&format!("{repository}@sha256:{}", "0".repeat(64)))
    {
        return None;
    }
    Some((host, port, path))
}

impl BuildSources {
    pub(crate) fn source(&self, project: Project) -> Option<&BuildSource> {
        self.projects.get(&project.0)
    }

    pub(crate) fn webhook(&self, project: Project) -> Option<&WebhookBinding> {
        self.source(project)?.webhook.as_ref()
    }

    pub(crate) fn github_reports(&self) -> impl Iterator<Item = (Project, &ReportTarget)> {
        self.projects.iter().filter_map(|(&id, source)| {
            source
                .github_reporting
                .as_ref()
                .map(|target| (Project(id), target))
        })
    }
}

impl BuildSource {
    pub(crate) fn github_reporting(&self) -> Option<&ReportTarget> {
        self.github_reporting.as_ref()
    }

    pub(crate) fn fingerprint(&self, integration: Option<&str>) -> Option<&str> {
        match integration {
            None => Some(&self.fingerprint),
            Some(id) => self
                .webhook
                .as_ref()
                .filter(|binding| binding.integration == id)
                .map(|binding| binding.fingerprint.as_str()),
        }
    }

    pub(crate) fn provider(&self) -> &str {
        &self.config.provider_instance
    }

    pub(crate) fn accepts(&self, image: &str) -> bool {
        provider::validate_image(image)
            && image.split_once('@').map(|(repo, _)| repo)
                == Some(self.config.deploy_repository.as_str())
    }
}

#[derive(Debug)]
pub(crate) struct BuildClaim {
    pub(crate) id: Build,
    pub(crate) project: Project,
    pub(crate) fingerprint: String,
    pub(crate) commit: String,
    pub(crate) attempt: i32,
    pub(crate) webhook_integration: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BuildReceipt {
    commit: String,
    image: String,
}

const LOG_LIMIT: usize = 32 * 1024;

#[derive(Default)]
struct LogCapture {
    bytes: VecDeque<u8>,
    truncated: bool,
}

impl LogCapture {
    async fn drain(&mut self, stream: &mut (impl AsyncRead + Unpin)) -> std::io::Result<()> {
        let mut buffer = [0; 4096];
        loop {
            let count = stream.read(&mut buffer).await?;
            if count == 0 {
                return Ok(());
            }
            let discard = (self.bytes.len() + count).saturating_sub(LOG_LIMIT);
            self.bytes.drain(..discard);
            self.bytes.extend(&buffer[..count]);
            self.truncated |= discard > 0;
        }
    }

    fn finish(self) -> Option<BuildAttemptLog> {
        if self.bytes.is_empty() {
            return None;
        }
        let bytes = Vec::from(self.bytes);
        let text: String = String::from_utf8_lossy(&bytes)
            .chars()
            .map(|ch| {
                if ch.is_control() && !matches!(ch, '\n' | '\t') {
                    '�'
                } else {
                    ch
                }
            })
            .collect();
        let truncated = self.truncated || text.len() > LOG_LIMIT;
        let text = text[text.ceil_char_boundary(text.len().saturating_sub(LOG_LIMIT))..].to_owned();
        Some(BuildAttemptLog { text, truncated })
    }
}

pub(crate) struct BuildAttemptLog {
    pub(crate) text: String,
    pub(crate) truncated: bool,
}

async fn execute(
    builder: &Path,
    source: &BuildSource,
    claim: &BuildClaim,
    logs: &mut LogCapture,
) -> std::result::Result<String, FailureCode> {
    let commit = claim.commit.as_str();
    if !provider::validate_commit(commit) {
        return Err(FailureCode::ProviderFailed);
    }
    let fetched = match &source.config.remote {
        Some(remote) => {
            let Some(repository) = git::fetch(remote, &source.config.allowed_ref, commit).await
            else {
                tracing::warn!(stage = "git_fetch", "private Git fetch failed");
                return Err(FailureCode::ProviderFailed);
            };
            Some(repository)
        }
        None => None,
    };
    let repository = fetched
        .as_ref()
        .map(tempfile::TempDir::path)
        .or(source.config.repository.as_deref())
        .ok_or(FailureCode::ProviderFailed)?;
    if !git::reachable(
        repository,
        &source.config.allowed_ref,
        commit,
        claim.webhook_integration.is_some(),
    )
    .await
    {
        tracing::warn!(
            stage = "git_ancestry",
            "build commit is outside the configured branch history"
        );
        return Err(if claim.webhook_integration.is_some() {
            FailureCode::StaleGeneration
        } else {
            FailureCode::ProviderFailed
        });
    }
    invoke_builder(builder, source, repository, commit, logs)
        .await
        .ok_or(FailureCode::ProviderFailed)
}

async fn invoke_builder(
    builder: &Path,
    source: &BuildSource,
    repository: &Path,
    commit: &str,
    logs: &mut LogCapture,
) -> Option<String> {
    let mut command = tokio::process::Command::new(builder);
    command
        .env_clear()
        .arg(repository)
        .arg(commit)
        .arg(&source.config.publish_repository)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for name in ["PATH", "HOME", "DOCKER_CONFIG"] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    let (mut child, group) = git::spawn_in_group(&mut command)?;
    let stdout = child.stdout.take()?;
    let mut stderr = child.stderr.take()?;
    let (receipt, log_read) = tokio::join!(
        async {
            let mut output = Vec::new();
            stdout.take(4097).read_to_end(&mut output).await?;
            Ok::<_, std::io::Error>(output)
        },
        logs.drain(&mut stderr)
    );
    let status = child.wait().await.ok()?;
    group.disarm();
    let output = receipt.ok()?;
    if output.len() > 4096 || log_read.is_err() || !status.success() {
        return None;
    }
    let receipt: BuildReceipt = serde_json::from_slice(&output).ok()?;
    let (repo, digest) = receipt.image.split_once('@')?;
    if receipt.commit != commit || repo != source.config.publish_repository {
        return None;
    }
    let image = format!("{}@{digest}", source.config.deploy_repository);
    source.accepts(&image).then_some(image)
}

pub async fn run(
    store: &PostgresStore,
    worker: &PostgresBuildQueue,
    sources: &BuildSources,
    mut stop: tokio::sync::watch::Receiver<()>,
) -> anyhow::Result<()> {
    let projects: Vec<i64> = sources.projects.keys().copied().collect();
    while stop.has_changed().is_ok() {
        let delay = match worker.claim_build(&projects).await {
            Ok(Some(job)) => {
                let build = job.id.0;
                let project = job.project.0;
                let attempt = job.attempt;
                tracing::info!(
                    build,
                    project,
                    attempt,
                    commit = job.commit,
                    "claimed app build"
                );
                let mut logs = LogCapture::default();
                let result = match sources.source(job.project) {
                    _ if attempt > MAX_ATTEMPTS => Err(FailureCode::ProviderFailed),
                    Some(source)
                        if source.fingerprint(job.webhook_integration.as_deref())
                            == Some(&job.fingerprint) =>
                    {
                        tokio::time::timeout(
                            BUILD_TIMEOUT,
                            execute(&sources.builder, source, &job, &mut logs).instrument(
                                tracing::info_span!("app_build", build, project, attempt),
                            ),
                        )
                        .await
                        .unwrap_or(Err(FailureCode::ProviderFailed))
                    }
                    _ => Err(FailureCode::OfferingUnavailable),
                };
                if let Err(error) = store.finish_build(&job, result, logs.finish()).await {
                    tracing::warn!(build, project, attempt, code = %error, "could not record app build outcome");
                    Duration::from_secs(1)
                } else {
                    continue;
                }
            }
            Ok(None) => Duration::from_millis(250),
            Err(error) => {
                tracing::warn!(code = %error, "could not claim app build");
                Duration::from_secs(1)
            }
        };
        if tokio::time::timeout(delay, stop.changed()).await.is_ok() {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod log_tests {
    use super::*;

    #[tokio::test]
    async fn logs_keep_a_bounded_safe_tail_and_drain_past_the_cap() {
        let mut bytes = vec![b'a'; LOG_LIMIT * 4];
        bytes.extend([0, 0xff, 0x1b]);
        bytes.extend(b"last failure\n");
        let mut reader = bytes.as_slice();
        let mut capture = LogCapture::default();
        capture.drain(&mut reader).await.unwrap();
        assert!(reader.is_empty());
        let output = capture.finish().unwrap();
        assert!(output.truncated);
        assert!(output.text.len() <= LOG_LIMIT);
        assert!(output.text.ends_with("last failure\n"));
        assert!(!output.text.chars().any(|ch| ch.is_control() && ch != '\n'));
    }
}
