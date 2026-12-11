//! Installation and project key scopes for an injected cache backend.

use std::{sync::Arc, time::Duration};

use anyhow::ensure;

use ::cache::{Cache, Error, validate_key};

/// Construct from trusted deployment configuration. A standalone plugin's
/// backend credential must be restricted independently of this Rust wrapper.
pub struct CacheBinding {
    backend: Arc<dyn Cache>,
    prefix: String,
}

impl CacheBinding {
    pub fn new(
        backend: Arc<dyn Cache>,
        deployment: &str,
        plugin: &str,
        installation: &str,
    ) -> anyhow::Result<Self> {
        ensure!(
            [deployment, plugin, installation]
                .into_iter()
                .all(valid_name),
            "invalid plugin cache namespace"
        );
        Ok(Self {
            backend,
            prefix: format!("spitzli:plugin-cache:v1:{deployment}:{plugin}:{installation}:"),
        })
    }

    /// Prefix used to provision the installation's access on a shared backend.
    pub fn prefix(&self) -> &str {
        &self.prefix
    }

    /// Bind a cache for values shared by the installation.
    pub fn installation(&self) -> Arc<dyn Cache> {
        self.bind("installation:".to_owned())
    }

    /// Bind a cache for a project already authorized for this request.
    pub fn project(&self, id: i64) -> anyhow::Result<Arc<dyn Cache>> {
        ensure!(id > 0, "invalid cache project");
        Ok(self.bind(format!("project:{id}:")))
    }

    fn bind(&self, scope: String) -> Arc<dyn Cache> {
        Arc::new(ScopedCache {
            backend: Arc::clone(&self.backend),
            prefix: format!("{}{scope}", self.prefix),
        })
    }
}

struct ScopedCache {
    backend: Arc<dyn Cache>,
    prefix: String,
}

impl ScopedCache {
    fn key(&self, key: &str) -> Result<String, Error> {
        validate_key(key)?;
        let qualified = format!("{}{key}", self.prefix);
        validate_key(&qualified)?;
        Ok(qualified)
    }
}

#[async_trait::async_trait]
impl Cache for ScopedCache {
    async fn get(&self, key: &str, max_bytes: usize) -> Result<Option<Vec<u8>>, Error> {
        self.backend.get(&self.key(key)?, max_bytes).await
    }

    async fn put(&self, key: &str, value: Vec<u8>, ttl: Duration) -> Result<(), Error> {
        self.backend.put(&self.key(key)?, value, ttl).await
    }

    async fn delete(&self, key: &str) -> Result<(), Error> {
        self.backend.delete(&self.key(key)?).await
    }
}

fn valid_name(name: &str) -> bool {
    name.len() <= 128
        && name
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && name.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'-' | b'_')
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use spitzli_memory_cache::MemoryCache;

    #[tokio::test]
    #[ignore = "requires the disposable Dragonfly ACL fixture"]
    async fn dragonfly_plugin_credential_cannot_escape_its_scope() -> anyhow::Result<()> {
        let url = std::env::var("SPITZLI_TEST_PLUGIN_CACHE_URL")?;
        let core_key = std::env::var("SPITZLI_TEST_CORE_CACHE_KEY")?;
        let backend: Arc<dyn Cache> =
            Arc::new(dragonfly_cache_provider::DragonflyCache::new(&url)?);
        let plugin =
            CacheBinding::new(Arc::clone(&backend), "test", "example.backup.v1", "default")?;
        let scope = plugin.project(123)?;
        let ttl = Duration::from_secs(30);

        scope.put("result", b"value".to_vec(), ttl).await?;
        assert_eq!(scope.get("result", 5).await?, Some(b"value".to_vec()));
        assert_eq!(scope.get("result", 4).await, Err(Error::ValueTooLarge));
        scope.delete("result").await?;
        scope.delete("result").await?;
        assert_eq!(scope.get("result", 5).await?, None);

        for outside in [
            core_key.as_str(),
            "spitzli:plugin-cache:v1:test:example.backup.v1:another:installation:result",
        ] {
            assert_eq!(backend.get(outside, 8).await, Err(Error::Unavailable));
            assert_eq!(
                backend.put(outside, vec![1], ttl).await,
                Err(Error::Unavailable)
            );
            assert_eq!(backend.delete(outside).await, Err(Error::Unavailable));
        }
        Ok(())
    }

    #[tokio::test]
    async fn project_keys_are_isolated_across_projects_plugins_and_installations() {
        let backend: Arc<dyn Cache> = Arc::new(MemoryCache::default());
        let make = |deployment, plugin, installation| {
            CacheBinding::new(Arc::clone(&backend), deployment, plugin, installation).unwrap()
        };
        let primary = make("prod", "example.backup.v1", "one");
        let another_installation = make("prod", "example.backup.v1", "two");
        let another_plugin = make("prod", "example.other.v1", "one");
        let another_deployment = make("staging", "example.backup.v1", "one");
        let one = primary.project(123).unwrap();
        let key = "result";
        let ttl = Duration::from_secs(30);
        one.put(key, vec![1], ttl).await.unwrap();
        for other in [
            primary.installation(),
            primary.project(124).unwrap(),
            another_installation.project(123).unwrap(),
            another_plugin.project(123).unwrap(),
            another_deployment.project(123).unwrap(),
        ] {
            assert_eq!(other.get(key, 1).await, Ok(None));
            other.put(key, vec![2], ttl).await.unwrap();
            other.delete(key).await.unwrap();
        }
        assert_eq!(one.get(key, 1).await, Ok(Some(vec![1])));
        one.delete(key).await.unwrap();
        assert_eq!(one.get(key, 1).await, Ok(None));
        assert_eq!(one.get("", 1).await, Err(Error::InvalidKey));
        assert_eq!(
            one.get(&"x".repeat(::cache::MAX_KEY_BYTES), 1).await,
            Err(Error::InvalidKey)
        );
        assert!(primary.project(0).is_err());
        assert!(CacheBinding::new(backend, "prod", "example:backup", "one").is_err());
    }
}
