use crate::{
    domain::{Build, Project},
    github_reporting::{ReportConfig, ReportTarget},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};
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
    pub remote: Option<RemoteGit>,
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
    pub builder: PathBuf,
    pub projects: BTreeMap<i64, BuildSource>,
}

pub struct BuildSource {
    pub config: SourceConfig,
    pub fingerprint: String,
    pub webhook: Option<WebhookBinding>,
    pub github_reporting: Option<ReportTarget>,
}

pub struct WebhookBinding {
    pub integration: String,
    pub adapter: &'static str,
    pub fingerprint: String,
    pub settings: WebhookConfig,
    pub branch: String,
    pub repository_url: String,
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
    pub fn source(&self, project: Project) -> Option<&BuildSource> {
        self.projects.get(&project.0)
    }

    pub fn webhook(&self, project: Project) -> Option<&WebhookBinding> {
        self.source(project)?.webhook.as_ref()
    }

    pub fn github_reports(&self) -> impl Iterator<Item = (Project, &ReportTarget)> {
        self.projects.iter().filter_map(|(&id, source)| {
            source
                .github_reporting
                .as_ref()
                .map(|target| (Project(id), target))
        })
    }
}

impl BuildSource {
    pub fn github_reporting(&self) -> Option<&ReportTarget> {
        self.github_reporting.as_ref()
    }

    pub fn fingerprint(&self, integration: Option<&str>) -> Option<&str> {
        match integration {
            None => Some(&self.fingerprint),
            Some(id) => self
                .webhook
                .as_ref()
                .filter(|binding| binding.integration == id)
                .map(|binding| binding.fingerprint.as_str()),
        }
    }

    pub fn provider(&self) -> &str {
        &self.config.provider_instance
    }

    pub fn accepts(&self, image: &str) -> bool {
        provider::validate_image(image)
            && image.split_once('@').map(|(repo, _)| repo)
                == Some(self.config.deploy_repository.as_str())
    }
}

#[derive(Debug)]
pub struct BuildClaim {
    pub id: Build,
    pub project: Project,
    pub fingerprint: String,
    pub commit: String,
    pub attempt: i32,
    pub webhook_integration: Option<String>,
    pub traceparent: Option<String>,
}

pub struct BuildAttemptLog {
    pub text: String,
    pub truncated: bool,
}

use serde::Serialize;
use url::Url;
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteGit {
    pub url: String,
    pub username: String,
    pub token_file: PathBuf,
    pub ca_file: Option<PathBuf>,
}

impl RemoteGit {
    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn resolve_paths(&mut self, base: &Path) {
        self.token_file = base.join(&self.token_file);
        if let Some(ca_file) = &mut self.ca_file {
            *ca_file = base.join(&*ca_file);
        }
    }

    pub fn validate(&mut self) -> anyhow::Result<()> {
        let url = Url::parse(&self.url).map_err(|_| anyhow::anyhow!("invalid private Git URL"))?;
        anyhow::ensure!(
            url.scheme() == "https"
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && url.path() != "/",
            "private Git requires a credential-free HTTPS repository URL",
        );
        anyhow::ensure!(
            (1..=128).contains(&self.username.len())
                && self
                    .username
                    .bytes()
                    .all(|byte| byte.is_ascii_graphic() && byte != b':'),
            "invalid private Git username",
        );
        self.url = url.into();
        Ok(())
    }
}
