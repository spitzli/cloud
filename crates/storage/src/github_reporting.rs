use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use url::Url;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReportConfig {
    pub app_id: u64,
    pub installation_id: u64,
    pub private_key_file: PathBuf,
    pub details_url: Option<String>,
    pub environment_url: Option<String>,
}

pub struct ReportTarget {
    pub app: i64,
    pub fingerprint: String,
    pub repository_id: u64,
    pub config: ReportConfig,
}

impl ReportTarget {
    pub fn github_ids(&self) -> (u64, u64, u64) {
        (
            self.config.app_id,
            self.config.installation_id,
            self.repository_id,
        )
    }
}

impl ReportConfig {
    pub fn validate(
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

pub fn render_details(template: &str, project: i64, app: i64, build: i64) -> String {
    template
        .replace("{project}", &project.to_string())
        .replace("{app}", &app.to_string())
        .replace("{build}", &build.to_string())
}
