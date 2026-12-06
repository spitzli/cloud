use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::Context as _;
use serde::Deserialize;
use server::{
    cache::{DragonflyJwksCache, JwksCache, MemoryJwksCache},
    extension::ExtensionFiles,
};
use url::Url;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    cache: Option<Cache>,
    pub extension: Option<ExtensionFiles>,
}

#[derive(Deserialize)]
#[serde(tag = "backend", rename_all = "snake_case", deny_unknown_fields)]
enum Cache {
    Memory {},
    Dragonfly { url: String, password_file: PathBuf },
}

impl Config {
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
