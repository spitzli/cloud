use std::{path::PathBuf, time::Duration};

use serde::Deserialize;
use sha2::{Digest, Sha256};
use url::Url;

use crate::{
    application::builds::BuildSources, domain::Project, storage::postgres::PostgresGithubReports,
};

mod api;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReportConfig {
    app_id: u64,
    installation_id: u64,
    pub(crate) private_key_file: PathBuf,
    details_url: Option<String>,
    environment_url: Option<String>,
}

pub(crate) struct ReportTarget {
    pub(crate) app: i64,
    pub(crate) fingerprint: String,
    repository_id: u64,
    config: ReportConfig,
}

impl ReportTarget {
    pub(crate) fn github_ids(&self) -> (u64, u64, u64) {
        (
            self.config.app_id,
            self.config.installation_id,
            self.repository_id,
        )
    }
}

impl ReportConfig {
    pub(crate) fn validate(
        self,
        repository_id: u64,
        app: i64,
        hook_fingerprint: &str,
    ) -> anyhow::Result<ReportTarget> {
        anyhow::ensure!(
            self.app_id > 0
                && self.installation_id > 0
                && !self.private_key_file.as_os_str().is_empty(),
            "configure a GitHub App, installation and private key file"
        );
        anyhow::ensure!(
            self.details_url.as_deref().is_none_or(valid_details_url),
            "GitHub details_url requires an HTTPS URL with {{project}}, {{app}} and {{build}} in its path"
        );
        anyhow::ensure!(
            self.environment_url.as_deref().is_none_or(valid_https_url),
            "GitHub environment_url requires an HTTPS URL"
        );
        let binding = serde_json::to_vec(&(
            hook_fingerprint,
            repository_id,
            self.app_id,
            self.installation_id,
            &self.details_url,
            &self.environment_url,
        ))?;
        Ok(ReportTarget {
            app,
            fingerprint: format!("{:x}", Sha256::digest(binding)),
            repository_id,
            config: self,
        })
    }
}

fn valid_details_url(template: &str) -> bool {
    let Some((host, path)) = template
        .strip_prefix("https://")
        .and_then(|url| url.split_once('/'))
    else {
        return false;
    };
    let mut rest = path.to_owned();
    for token in ["{project}", "{app}", "{build}"] {
        if !path.contains(token) {
            return false;
        }
        rest = rest.replace(token, "");
    }
    !host.contains(['{', '}'])
        && !rest.contains(['{', '}'])
        && valid_https_url(&render_details(template, 1, 2, 3))
}

fn valid_https_url(value: &str) -> bool {
    value.len() <= 2048
        && !value.contains(['\\', '@'])
        && !value
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
        && Url::parse(value).is_ok_and(|url| {
            url.scheme() == "https"
                && url.host().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
        })
}

fn render_details(template: &str, project: i64, app: i64, build: i64) -> String {
    template
        .replace("{project}", &project.to_string())
        .replace("{app}", &app.to_string())
        .replace("{build}", &build.to_string())
}

pub async fn run(
    queue: &PostgresGithubReports,
    sources: &BuildSources,
    stop: tokio::sync::watch::Receiver<()>,
) -> anyhow::Result<()> {
    let client = api::client()?;
    let reporters: Vec<_> = sources
        .github_reports()
        .map(|(project, target)| (project, target, api::Reporter::new(client.clone(), target)))
        .collect();
    anyhow::ensure!(
        !reporters.is_empty(),
        "configure github_reporting for at least one source"
    );
    run_reporters(queue, reporters, stop).await
}

async fn run_reporters(
    queue: &PostgresGithubReports,
    mut reporters: Vec<(Project, &ReportTarget, api::Reporter<'_>)>,
    mut stop: tokio::sync::watch::Receiver<()>,
) -> anyhow::Result<()> {
    while stop.has_changed().is_ok() {
        let mut worked = false;
        for (project, target, reporter) in &mut reporters {
            if stop.has_changed().is_err() {
                return Ok(());
            }
            if !reporter.ready() {
                continue;
            }
            let job = match queue.claim(*project, target).await {
                Ok(Some(job)) => job,
                Ok(None) => continue,
                Err(error) => {
                    tracing::warn!(project = project.0, app = target.app, code = %error, "could not claim GitHub report");
                    continue;
                }
            };
            worked = true;
            let remote =
                match tokio::time::timeout(Duration::from_secs(40), reporter.send(&job)).await {
                    Ok(result) => result,
                    Err(_) => Err(api::ReportError::Timeout),
                };
            if let Err(error) = &remote {
                tracing::warn!(project = project.0, app = target.app, build = job.build,
                    kind = ?job.kind, state = job.state, code = %error, "GitHub report will retry");
            }
            let remote_id = remote.ok();
            match queue.complete(&job, remote_id).await {
                Ok(true) if remote_id.is_some() => tracing::info!(
                    project = project.0, app = target.app, build = job.build, commit = job.commit,
                    kind = ?job.kind, state = job.state, remote_id, "published GitHub report"
                ),
                Ok(true) => {}
                _ => tracing::warn!(project = project.0, app = target.app, build = job.build,
                    kind = ?job.kind, "could not checkpoint GitHub report"),
            }
        }
        if !worked
            && tokio::time::timeout(Duration::from_secs(1), stop.changed())
                .await
                .is_ok()
        {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn github_reporting_requires_a_safe_details_template_only_when_configured() {
        let config = |details_url| ReportConfig {
            app_id: 1,
            installation_id: 2,
            private_key_file: "/run/fixture/github.pem".into(),
            details_url,
            environment_url: None,
        };
        assert!(config(None).validate(3, 4, "hook").is_ok());
        assert!(
            config(Some(
                "https://console.example/{project}/{app}/{build}".into()
            ))
            .validate(3, 4, "hook")
            .is_ok()
        );
        assert!(
            config(Some(
                "https://console.example/{project}/{app}/{build}?token=x".into()
            ))
            .validate(3, 4, "hook")
            .is_err()
        );
    }
}
