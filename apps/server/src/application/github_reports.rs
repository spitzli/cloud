use std::time::Duration;

use crate::{
    application::builds::BuildSources, domain::Project, storage::github_reports::ReportStore,
};

mod api;

pub use spitzli_storage::github_reporting::{ReportConfig, ReportTarget, render_details};
pub async fn run(
    queue: &dyn ReportStore,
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
    queue: &dyn ReportStore,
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
