use std::{collections::VecDeque, path::Path, process::Stdio, time::Duration};

use serde::Deserialize;
use tokio::io::{AsyncRead, AsyncReadExt};
use tracing::{Instrument, Span};
use wire::cloud::FailureCode;

use crate::storage::app_builds::{BuildQueue, BuildStore};
use crate::telemetry;

mod git;

pub(crate) const MAX_ATTEMPTS: i32 = 3;
const BUILD_TIMEOUT: Duration = Duration::from_secs(400);

pub use spitzli_storage::builds::*;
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
    store: &dyn BuildStore,
    worker: &dyn BuildQueue,
    sources: &BuildSources,
    mut stop: tokio::sync::watch::Receiver<()>,
) -> anyhow::Result<()> {
    let projects: Vec<i64> = sources.projects.keys().copied().collect();
    while stop.has_changed().is_ok() {
        let delay = match worker.claim_build(&projects).await {
            Ok(Some(mut job)) => {
                let build = job.id.0;
                let project = job.project.0;
                let attempt = job.attempt;
                let span = tracing::info_span!(
                    target: "spitzli.telemetry", "deploy.build.worker",
                    otel.status_code = tracing::field::Empty
                );
                telemetry::link_parent(&span, job.traceparent.as_deref());
                let trace_id = telemetry::trace_id(&span).unwrap_or_default();
                let retry_delay = async {
                tracing::info!(
                    build,
                    project,
                    attempt,
                    commit = job.commit,
                    %trace_id,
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
                if result.is_err() {
                    Span::current().record("otel.status_code", "ERROR");
                }
                let queue = tracing::info_span!(target: "spitzli.telemetry", "deploy.queue.provider");
                job.traceparent = telemetry::traceparent(&queue).or_else(|| job.traceparent.take());
                if let Err(error) = store.finish_build(&job, result, logs.finish()).instrument(queue).await {
                    tracing::warn!(build, project, attempt, code = %error, "could not record app build outcome");
                    Some(Duration::from_secs(1))
                } else {
                    None
                }
                }
                .instrument(span)
                .await;
                let Some(delay) = retry_delay else { continue };
                delay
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
