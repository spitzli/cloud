#[cfg(feature = "dragonfly")]
mod jwks_cache;

use std::{
    collections::BTreeMap,
    fs,
    io::Read as _,
    path::{Path, PathBuf},
    sync::Arc,
};
#[cfg(feature = "zitadel")]
use zitadel_identity_provider::management::ManagementConfig;

use anyhow::Context as _;
use cache::Cache;
#[cfg(feature = "dragonfly")]
use dragonfly_cache_provider::DragonflyCache;
use serde::Deserialize;
use server::{
    application::builds::BuildConfig,
    extension::ExtensionFiles,
    identity::{AccountIdentityConfig, OperatorIdentityConfig},
    transport::{github_console::GithubConsoleConfig, mcp_delegations::McpDelegationConfig},
};
use spitzli_file_storage::config::FileStorageConfig;
use spitzli_memory_cache::MemoryCache;
use url::Url;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub database: Database,
    pub source_offer_url: Option<Url>,
    cache: Option<CacheConfig>,
    pub worker_concurrency: Option<usize>,
    #[serde(rename = "smtp")]
    _smtp: Option<spitzli_storage::installation_config::SmtpProfile>,
    pub mail_runtime: Option<super::mail::Settings>,
    pub accounts: Option<AccountIdentityConfig>,
    pub organization_only: bool,
    pub saas: Option<crate::saas::Settings>,
    pub saas_runners: BTreeMap<String, crate::saas::Runner>,
    pub saas_plugins: BTreeMap<String, PathBuf>,
    #[serde(skip)]
    pub saas_catalog: server::transport::saas::Catalog,
    #[serde(skip)]
    pub saas_plan: Option<crate::saas::Plan>,
    pub organization_onboarding_identity: Option<AccountIdentityConfig>,
    pub organization_onboarding_token_file: Option<PathBuf>,
    pub api_clients: Vec<String>,
    pub operator_identity: Option<OperatorIdentityConfig>,
    #[cfg(feature = "zitadel")]
    pub identity_management: Option<ManagementConfig>,
    pub identity_plugins: BTreeMap<String, crate::identity_plugins::Installation>,
    pub identity_provider: crate::identity_plugins::Selection,
    pub mcp_delegations: Option<McpDelegationConfig>,
    pub extension: Option<ExtensionFiles>,
    pub extensions: Vec<ExtensionFiles>,
    pub plugin_database: Option<spitzli_postgres::plugin_database::Settings>,
    pub builds: Option<BuildConfig>,
    pub github_console: Option<GithubConsoleConfig>,
    #[cfg(feature = "app-domains")]
    pub app_domains: Option<spitzli_app_domains::Settings>,
    pub workload_exchange: bool,
    pub file_storage: Option<FileStorageConfig>,
    pub file_secret_dir: Option<PathBuf>,
    pub instance_secrets: Option<server::instances::KeyringConfig>,
    /// Database viewer plugin (ADR 0010): view origins and its Core token.
    pub database_viewer: Option<server::transport::viewer::Settings>,
    /// Seconds before a requested instance deletion starts; default 24 hours.
    instance_delete_grace_seconds: Option<i32>,
    instance_delete_grace_min_seconds: Option<i32>,
    instance_delete_grace_max_seconds: Option<i32>,
    pub event_queue: Option<EventQueue>,
    pub event_consumers: BTreeMap<String, crate::event_dispatch::Settings>,
    #[serde(rename = "plugin_events")]
    _plugin_events: Option<bool>,
}

#[derive(Deserialize)]
#[serde(tag = "backend", rename_all = "snake_case", deny_unknown_fields)]
pub enum Database {
    Postgres {},
}

impl Default for Database {
    fn default() -> Self {
        Self::Postgres {}
    }
}

#[derive(Deserialize)]
#[serde(tag = "backend", rename_all = "snake_case", deny_unknown_fields)]
pub enum EventQueue {
    Database {},
    Memory {
        capacity: usize,
    },
    #[cfg(feature = "rabbitmq")]
    Rabbitmq(rabbitmq_queue_provider::Settings),
}

#[derive(Deserialize)]
#[serde(tag = "backend", rename_all = "snake_case", deny_unknown_fields)]
enum CacheConfig {
    Memory {},
    #[cfg(feature = "dragonfly")]
    Dragonfly {
        url: String,
        password_file: PathBuf,
        integrity_key_file: PathBuf,
    },
}

impl Config {
    pub fn take_extensions(&mut self) -> Vec<ExtensionFiles> {
        self.extension
            .take()
            .into_iter()
            .chain(std::mem::take(&mut self.extensions))
            .collect()
    }

    pub fn identity_issuer(&self) -> anyhow::Result<Option<String>> {
        crate::identity_plugins::configured_issuer(&self.identity_plugins, &self.identity_provider)
    }

    pub fn required_identity_issuer(&self) -> anyhow::Result<String> {
        self.identity_issuer()?
            .context("configure an identity issuer")
    }

    pub fn durable_event_queue(self) -> anyhow::Result<EventQueue> {
        let queue = self.event_queue.unwrap_or(EventQueue::Database {});
        anyhow::ensure!(
            !matches!(queue, EventQueue::Memory { .. }),
            "plugin-event-relay requires durable delivery; select database or rabbitmq"
        );
        Ok(queue)
    }

    pub fn instance_keyring(&self) -> anyhow::Result<Option<Arc<server::instances::Keyring>>> {
        self.instance_secrets
            .as_ref()
            .map(|settings| server::instances::Keyring::load(settings).map(Arc::new))
            .transpose()
    }

    pub fn instance_delete_grace(&self) -> anyhow::Result<server::instances::DeleteGrace> {
        use server::domain::offering::MAX_DELETE_GRACE_SECONDS;
        let grace = server::instances::DeleteGrace {
            default_seconds: self.instance_delete_grace_seconds.unwrap_or(86_400),
            min_seconds: self.instance_delete_grace_min_seconds.unwrap_or(3_600),
            max_seconds: self
                .instance_delete_grace_max_seconds
                .unwrap_or(MAX_DELETE_GRACE_SECONDS),
        };
        anyhow::ensure!(
            grace.min_seconds >= 0
                && grace.max_seconds <= MAX_DELETE_GRACE_SECONDS
                && (grace.min_seconds..=grace.max_seconds).contains(&grace.default_seconds),
            "require 0 <= instance_delete_grace_min_seconds <= instance_delete_grace_seconds <= instance_delete_grace_max_seconds <= 2592000"
        );
        Ok(grace)
    }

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
        Self::parse(path, &yaml)
    }

    fn parse(path: &Path, yaml: &[u8]) -> anyhow::Result<Self> {
        let mut config: Self =
            yaml_serde::from_slice(yaml).map_err(|error| match error.location() {
                Some(location) => anyhow::anyhow!(
                    "invalid server YAML at line {}, column {}",
                    location.line(),
                    location.column()
                ),
                None => anyhow::anyhow!("invalid server YAML"),
            })?;
        if let Some(url) = &config.source_offer_url {
            validate_source_offer(url)?;
        }
        let directory = path.parent().unwrap_or_else(|| Path::new("."));
        if let Some(settings) = &mut config.mail_runtime {
            settings.resolve_paths(directory);
        }
        if let Some(settings) = &mut config.plugin_database {
            settings.resolve_paths(directory);
        }
        if let Some(settings) = &mut config.instance_secrets {
            settings.resolve_paths(directory);
        }
        if let Some(settings) = &mut config.database_viewer {
            settings.validate()?;
            settings.resolve_paths(directory);
        }

        anyhow::ensure!(
            config.organization_onboarding_identity.is_some()
                == config.organization_onboarding_token_file.is_some(),
            "configure both organization onboarding identity and token file"
        );
        if let Some(token_file) = &mut config.organization_onboarding_token_file {
            anyhow::ensure!(
                config.organization_only,
                "organization onboarding requires organization_only"
            );
            *token_file = directory.join(&*token_file);
        }

        #[cfg(feature = "dragonfly")]
        if let Some(CacheConfig::Dragonfly {
            password_file,
            integrity_key_file,
            ..
        }) = &mut config.cache
        {
            *password_file = directory.join(&*password_file);
            *integrity_key_file = directory.join(&*integrity_key_file);
        }
        #[cfg(feature = "rabbitmq")]
        if let Some(EventQueue::Rabbitmq(queue)) = &mut config.event_queue {
            queue.resolve_paths(directory);
        }
        #[cfg(feature = "zitadel")]
        if let Some(management) = &mut config.identity_management {
            management.resolve_paths(directory);
        }
        for consumer in config.event_consumers.values_mut() {
            consumer.resolve_paths(directory);
        }
        for plugin in config.identity_plugins.values_mut() {
            plugin.resolve_paths(directory);
        }
        for extension in config.extension.iter_mut().chain(&mut config.extensions) {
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
        if let Some(secret_dir) = &mut config.file_secret_dir {
            anyhow::ensure!(
                cfg!(feature = "file-storage"),
                "file_secret_dir requires the file-storage feature"
            );
            *secret_dir =
                fs::canonicalize(directory.join(&*secret_dir)).context("open file_secret_dir")?;
            anyhow::ensure!(secret_dir.is_dir(), "file_secret_dir must be a directory");
        }
        if let Some(EventQueue::Memory { capacity }) = config.event_queue.as_ref() {
            anyhow::ensure!(
                (1..=65536).contains(capacity),
                "event_queue memory capacity must be 1–65536"
            );
        }
        crate::saas::prepare(&mut config, directory)?;
        Ok(config)
    }

    pub fn onboarding_secret(
        &self,
    ) -> anyhow::Result<Option<server::transport::organization_onboarding::OnboardingSecret>> {
        self.organization_onboarding_token_file
            .as_deref()
            .map(|path| {
                let secret = crate::identity_plugins::credential(path)?;
                server::transport::organization_onboarding::OnboardingSecret::from_secret(&secret)
            })
            .transpose()
    }

    pub fn validate_runtime_secrets(self) -> anyhow::Result<()> {
        self.cache()?;
        self.onboarding_secret()?;
        #[cfg(feature = "rabbitmq")]
        if let Some(EventQueue::Rabbitmq(settings)) = self.event_queue {
            rabbitmq_queue_provider::RabbitMq::open(settings)?;
        }
        Ok(())
    }

    pub fn cache(&self) -> anyhow::Result<Arc<dyn Cache>> {
        match &self.cache {
            None | Some(CacheConfig::Memory {}) => Ok(Arc::new(MemoryCache::default())),
            #[cfg(feature = "dragonfly")]
            Some(CacheConfig::Dragonfly {
                url,
                password_file,
                integrity_key_file,
            }) => {
                let url = dragonfly_url(url, password_file)?;
                let key = cache_integrity_key(integrity_key_file)?;
                let backend = Arc::new(DragonflyCache::new(url.as_str())?);
                Ok(Arc::new(jwks_cache::SignedCache::new(backend, key)))
            }
        }
    }
}

fn validate_source_offer(url: &Url) -> anyhow::Result<()> {
    anyhow::ensure!(
        url.scheme() == "https"
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "source_offer_url must be a public HTTPS URL without credentials, query or fragment"
    );
    Ok(())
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

pub fn managed_seed(
    path: &Path,
    bytes: &[u8],
) -> anyhow::Result<(
    serde_json::Value,
    Option<spitzli_storage::installation_config::SaasSeed>,
)> {
    use server::storage::installation_config::SECTIONS;

    let parsed = yaml_serde::from_slice::<Config>(bytes)
        .map_err(|_| anyhow::anyhow!("invalid server YAML"))?;
    let seed = if parsed.saas.is_some() {
        Config::parse(path, bytes)?.saas_plan.map(|plan| {
            spitzli_storage::installation_config::SaasSeed {
                pin: plan.spec.pin(),
                spec: serde_json::json!(plan.spec),
                bundle: plan.bundle,
            }
        })
    } else {
        None
    };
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
    Ok((settings.into(), seed))
}

#[cfg(feature = "dragonfly")]
fn open_cache_secret(path: &Path) -> anyhow::Result<fs::File> {
    use rustix::fs::{Mode, OFlags};
    use std::os::unix::fs::MetadataExt as _;
    let fd = rustix::fs::open(
        path,
        OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NONBLOCK,
        Mode::empty(),
    )?;
    let file = fs::File::from(fd);
    let metadata = file.metadata()?;
    anyhow::ensure!(
        metadata.is_file() && metadata.mode() & 0o037 == 0,
        "cache secret must be a regular file without public access or group write permissions"
    );
    Ok(file)
}

#[cfg(feature = "dragonfly")]
fn cache_integrity_key(path: &Path) -> anyhow::Result<[u8; 32]> {
    let mut bytes = Vec::new();
    open_cache_secret(path)
        .context("open cache.integrity_key_file")?
        .take(33)
        .read_to_end(&mut bytes)
        .context("read cache.integrity_key_file")?;
    bytes
        .try_into()
        .map_err(|_| anyhow::anyhow!("cache.integrity_key_file must contain exactly 32 raw bytes"))
}

#[cfg(feature = "dragonfly")]
fn dragonfly_url(url: &str, password_file: &Path) -> anyhow::Result<Url> {
    let mut url = Url::parse(url).map_err(|_| anyhow::anyhow!("invalid cache.url"))?;
    anyhow::ensure!(
        url.password().is_none(),
        "configure the password via cache.password_file"
    );
    let mut password = String::new();
    open_cache_secret(password_file)
        .context("open cache.password_file")?
        .take(4097)
        .read_to_string(&mut password)
        .context("read cache.password_file")?;
    anyhow::ensure!(password.len() <= 4096, "cache.password_file exceeds 4 KiB");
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
    fn deletion_grace_bounds_include_default() {
        let mut config = Config::default();
        let policy = config.instance_delete_grace().unwrap();
        assert_eq!(
            (
                policy.min_seconds,
                policy.default_seconds,
                policy.max_seconds
            ),
            (3600, 86400, 2592000)
        );
        config.instance_delete_grace_seconds = Some(0);
        assert!(config.instance_delete_grace().is_err());
        config.instance_delete_grace_min_seconds = Some(0);
        assert!(config.instance_delete_grace().is_ok());
        config.instance_delete_grace_max_seconds = Some(2592001);
        assert!(config.instance_delete_grace().is_err());
        config.instance_delete_grace_max_seconds = Some(3600);
        config.instance_delete_grace_seconds = Some(3601);
        assert!(config.instance_delete_grace().is_err());
    }

    #[cfg(feature = "dragonfly")]
    #[test]
    fn dragonfly_rejects_unbounded_or_public_credentials() {
        use std::os::unix::fs::PermissionsExt as _;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cache-secret");
        let url = "redis://127.0.0.1:6379";
        fs::write(&path, "cache-password\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o440)).unwrap();
        assert_eq!(
            dragonfly_url(url, &path).unwrap().password(),
            Some("cache-password")
        );
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        fs::write(&path, "a".repeat(4097)).unwrap();
        assert!(
            dragonfly_url(url, &path)
                .unwrap_err()
                .to_string()
                .contains("exceeds 4 KiB")
        );
        fs::write(&path, [1; 32]).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(cache_integrity_key(&path).is_err());
        assert!(dragonfly_url(url, directory.path()).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap();
        assert_eq!(cache_integrity_key(&path).unwrap(), [1; 32]);
    }

    #[test]
    fn source_offer_uses_a_stable_https_address() {
        assert!(
            validate_source_offer(&Url::parse("https://downloads.example/source.tar.gz").unwrap())
                .is_ok()
        );
        for url in [
            "http://downloads.example/source.tar.gz",
            "https://name:password@downloads.example/source.tar.gz",
            "https://downloads.example/source.tar.gz?signed=value",
            "https://downloads.example/source.tar.gz#source",
        ] {
            assert!(validate_source_offer(&Url::parse(url).unwrap()).is_err());
        }
    }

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
    fn durable_relay_defaults_to_database_and_rejects_transient_handoff() {
        assert!(matches!(
            Config::default().durable_event_queue().unwrap(),
            EventQueue::Database {}
        ));
        let local: Config =
            yaml_serde::from_str("event_queue: {backend: memory, capacity: 128}").unwrap();
        assert!(local.durable_event_queue().is_err());
        assert!(
            yaml_serde::from_str::<Config>("event_queue: {backend: database, uri: ignored}")
                .is_err()
        );
        assert!(yaml_serde::from_str::<Config>("event_queue: {backend: unknown}").is_err());
    }

    #[test]
    fn config_selects_a_backend_and_rejects_unknown_fields() {
        #[cfg(feature = "dragonfly")]
        let config: Config = yaml_serde::from_str("cache:\n  backend: dragonfly\n  url: redis://127.0.0.1:6379/0\n  password_file: cache-password\n  integrity_key_file: cache-integrity-key").unwrap();
        #[cfg(feature = "dragonfly")]
        assert!(matches!(config.cache, Some(CacheConfig::Dragonfly { .. })));
        let example: Config =
            yaml_serde::from_str(include_str!("../../../cloud.example.yml")).unwrap();
        assert!(matches!(example.cache, Some(CacheConfig::Memory {})));
        assert!(matches!(example.database, Database::Postgres {}));
        assert!(yaml_serde::from_str::<Config>("database: {backend: unavailable}").is_err());
        assert!(
            yaml_serde::from_str::<Config>("database: {backend: postgres, password: unsafe}")
                .is_err()
        );

        assert!(matches!(example.event_queue, Some(EventQueue::Database {})));
        assert_eq!(example.worker_concurrency().unwrap(), 1);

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
        #[cfg(feature = "dragonfly")]
        assert!(
            dragonfly_url("redis://:inline@127.0.0.1:6379/0", Path::new("unused"))
                .unwrap_err()
                .to_string()
                .contains("password_file")
        );
    }
}
