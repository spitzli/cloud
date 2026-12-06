use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use jsonwebtoken::jwk::JwkSet;
use tokio::sync::Mutex;

mod dragonfly;
pub use dragonfly::DragonflyJwksCache;

pub(crate) const JWKS_TTL: Duration = Duration::from_secs(30);

/// Cache of validated issuer key sets. A miss or unavailable backend falls back to the issuer.
/// Implementations belong inside the verifier's trust boundary and enforce the requested TTL.
#[async_trait::async_trait]
pub trait JwksCache: Send + Sync {
    async fn get(&self, issuer: &str) -> Option<Arc<JwkSet>>;
    async fn put(&self, issuer: &str, keys: Arc<JwkSet>, ttl: Duration);
}

#[derive(Default)]
pub struct MemoryJwksCache(Mutex<Option<Entry>>);

struct Entry {
    issuer: String,
    keys: Arc<JwkSet>,
    loaded: Instant,
    ttl: Duration,
}

#[async_trait::async_trait]
impl JwksCache for MemoryJwksCache {
    async fn get(&self, issuer: &str) -> Option<Arc<JwkSet>> {
        self.0
            .lock()
            .await
            .as_ref()
            .filter(|entry| entry.issuer == issuer && entry.loaded.elapsed() < entry.ttl)
            .map(|entry| entry.keys.clone())
    }

    async fn put(&self, issuer: &str, keys: Arc<JwkSet>, ttl: Duration) {
        *self.0.lock().await = Some(Entry {
            issuer: issuer.into(),
            keys,
            loaded: Instant::now(),
            ttl,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn memory_keys_are_issuer_scoped_and_expire() {
        let cache = MemoryJwksCache::default();
        let keys = Arc::new(JwkSet { keys: Vec::new() });
        let issuer = "https://issuer.example";
        assert!(cache.get(issuer).await.is_none());
        cache
            .put(issuer, keys.clone(), Duration::from_secs(30))
            .await;
        assert!(Arc::ptr_eq(&cache.get(issuer).await.unwrap(), &keys));
        assert!(cache.get("https://other.example").await.is_none());
        cache.put(issuer, keys, Duration::ZERO).await;
        assert!(cache.get(issuer).await.is_none());
    }
}
