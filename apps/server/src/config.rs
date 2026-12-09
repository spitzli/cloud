use std::{
    fs,
    io::Read as _,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::Context as _;
use serde::Deserialize;
use server::{
    application::builds::BuildConfig,
    cache::{DragonflyJwksCache, JwksCache, MemoryJwksCache},
    extension::ExtensionFiles,
    identity::{AccountIdentityConfig, OperatorIdentityConfig},
    identity_management::ManagementConfig,
    storage::file_config::FileStorageConfig,
    transport::{github_console::GithubConsoleConfig, mcp_delegations::McpDelegationConfig},
};
use url::Url;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    cache: Option<Cache>,
    pub worker_concurrency: Option<usize>,
    pub accounts: Option<AccountIdentityConfig>,
    pub operator_identity: Option<OperatorIdentityConfig>,
    pub identity_management: Option<ManagementConfig>,
    pub mcp_delegations: Option<McpDelegationConfig>,
    pub extension: Option<ExtensionFiles>,
    pub builds: Option<BuildConfig>,
    pub github_console: Option<GithubConsoleConfig>,
    pub app_domains: Option<AppDomainsConfig>,
    pub workload_exchange: bool,
    pub file_storage: Option<FileStorageConfig>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppDomainsConfig {
    pub dns_resolver: SocketAddr,
    #[serde(default)]
    pub allow_site: bool,
}

#[derive(Deserialize)]
#[serde(tag = "backend", rename_all = "snake_case", deny_unknown_fields)]
enum Cache {
    Memory {},
    Dragonfly { url: String, password_file: PathBuf },
}

impl Config {
    pub fn worker_concurrency(&self) -> anyhow::Result<usize> {
        let concurrency = self.worker_concurrency.unwrap_or(1);
        anyhow::ensure!(
            (1..=8).contains(&concurrency),
            "worker_concurrency must be 1–8"
        );
        Ok(concurrency)
    }

    pub fn load(path: Option<&Path>) -> anyhow::Result<Self> {
        let Some(path) = path else {
            return Ok(Self::default());
        };
        let yaml =
            fs::read(path).with_context(|| format!("read server config {}", path.display()))?;
        let mut config: Self =
            yaml_serde::from_slice(&yaml).map_err(|error| match error.location() {
                Some(location) => anyhow::anyhow!(
                    "invalid server YAML at line {}, column {}",
                    location.line(),
                    location.column()
                ),
                None => anyhow::anyhow!("invalid server YAML"),
            })?;
        let directory = path.parent().unwrap_or_else(|| Path::new("."));
        if let Some(Cache::Dragonfly { password_file, .. }) = &mut config.cache {
            *password_file = directory.join(&*password_file);
        }
        if let Some(management) = &mut config.identity_management {
            management.resolve_paths(directory);
        }
        if let Some(extension) = &mut config.extension {
            extension.manifest = directory.join(&extension.manifest);
            extension.descriptors = directory.join(&extension.descriptors);
            if let Some(token_file) = &mut extension.provider_token_file {
                *token_file = directory.join(&*token_file);
            }
            for provider in &mut extension.providers {
                provider.token_file = directory.join(&provider.token_file);
            }
        }
        if let Some(builds) = &mut config.builds {
            builds.resolve_paths(directory);
        }
        if let Some(github) = &mut config.github_console {
            github.resolve_paths(directory);
        }
        if let Some(mcp) = &mut config.mcp_delegations {
            mcp.resolve_paths(directory);
        }
        if let Some(storage) = &mut config.file_storage {
            storage.resolve_paths(directory)?;
        }
        Ok(config)
    }

    pub fn jwks_cache(&self) -> anyhow::Result<Arc<dyn JwksCache>> {
        match &self.cache {
            None | Some(Cache::Memory {}) => Ok(Arc::new(MemoryJwksCache::default())),
            Some(Cache::Dragonfly { url, password_file }) => {
                let url = dragonfly_url(url, password_file)?;
                Ok(Arc::new(DragonflyJwksCache::new(url.as_str())?))
            }
        }
    }
}

pub fn read_seed(path: &Path) -> anyhow::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(128 * 1024 + 1)
        .read_to_end(&mut bytes)?;
    anyhow::ensure!(
        bytes.len() <= 128 * 1024,
        "configuration seed exceeds 128 KiB"
    );
    Ok(bytes)
}

pub fn managed_seed(bytes: &[u8]) -> anyhow::Result<serde_json::Value> {
    use server::storage::postgres::installation_config::SECTIONS;

    yaml_serde::from_slice::<Config>(bytes).map_err(|_| anyhow::anyhow!("invalid server YAML"))?;
    let input: serde_json::Value = yaml_serde::from_slice(bytes)
        .map_err(|_| anyhow::anyhow!("invalid YAML for configuration import"))?;
    let settings = SECTIONS
        .iter()
        .filter_map(|key| {
            input
                .get(*key)
                .map(|value| ((*key).to_owned(), value.clone()))
        })
        .collect::<serde_json::Map<_, _>>();
    Ok(settings.into())
}

fn dragonfly_url(url: &str, password_file: &Path) -> anyhow::Result<Url> {
    let mut url = Url::parse(url).map_err(|_| anyhow::anyhow!("invalid cache.url"))?;
    anyhow::ensure!(
        url.password().is_none(),
        "configure the password via cache.password_file"
    );
    let password = fs::read_to_string(password_file).context("read cache.password_file")?;
    let password = password.trim_end_matches(['\r', '\n']);
    anyhow::ensure!(!password.is_empty(), "cache.password_file is empty");
    url.set_password(Some(password))
        .map_err(|_| anyhow::anyhow!("invalid cache.url for authenticated Dragonfly"))?;
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_config_allows_a_private_pull_registry_with_the_same_repository_path() {
        let validate = |publish: &str, deploy: &str| {
            let yaml = format!(
                "builder: /usr/bin/git-builder
projects:
  '123456789':
    repository: /srv/fixture
    allowed_ref: refs/heads/main
    publish_repository: {publish}
    deploy_repository: {deploy}
    provider_instance: staging"
            );
            yaml_serde::from_str::<BuildConfig>(&yaml)
                .unwrap()
                .validate()
        };
        assert!(validate("localhost:6000/test/app", "registry.example.com/test/app").is_ok());
        assert!(
            validate(
                "localhost:6000/test/app",
                "registry.example.com:5443/test/app"
            )
            .is_ok()
        );
        assert!(validate("localhost:6000/test/app", "127.0.0.1:5000/test/app").is_ok());
        assert!(
            validate(
                "registry.example.com:5443/test/app",
                "registry.example.com/test/app"
            )
            .is_err()
        );
        assert!(validate("localhost:6000/test/app", "registry.example.com/other/app").is_err());
        assert!(validate("localhost:6000/test/app", "unqualified/test/app").is_err());
        assert!(validate("localhost:6000/test/app", "localhost/test/app").is_err());
    }

    #[test]
    fn config_selects_a_backend_and_rejects_unknown_fields() {
        let config: Config = yaml_serde::from_str("cache:\n  backend: dragonfly\n  url: redis://127.0.0.1:6379/0\n  password_file: cache-password").unwrap();
        assert!(matches!(config.cache, Some(Cache::Dragonfly { .. })));
        assert!(
            yaml_serde::from_str::<Config>("{}")
                .unwrap()
                .cache
                .is_none()
        );
        assert!(
            yaml_serde::from_str::<Config>("cache: {backend: memory, url: unexpected}").is_err()
        );
        assert!(yaml_serde::from_str::<Config>("cache: {backend: unknown}").is_err());
        assert!(
            dragonfly_url("redis://:inline@127.0.0.1:6379/0", Path::new("unused"))
                .unwrap_err()
                .to_string()
                .contains("password_file")
        );
    }
}
