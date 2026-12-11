use std::{
    future::Future,
    sync::{Arc, RwLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use cache::Cache;
use jsonwebtoken::jwk::JwkSet;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;
use wire::cloud::FailureCode;

use crate::domain::Result;

const TTL: Duration = Duration::from_secs(30);
const REFRESH_BACKOFF: Duration = Duration::from_secs(1);
const WARN_INTERVAL: Duration = Duration::from_secs(60);
const MAX_ENTRY_BYTES: usize = 70 * 1024;

pub(crate) struct JwksCache {
    backend: Arc<dyn Cache>,
    issuer: String,
    key: String,
    local: RwLock<Option<Local>>,
    retry_after: Mutex<Option<Instant>>,
    warn_after: std::sync::Mutex<Option<Instant>>,
}

struct Local {
    keys: Arc<JwkSet>,
    issued_ms: u64,
    expires_ms: u64,
    deadline: Instant,
}

#[derive(Deserialize)]
struct Entry {
    issuer: String,
    issued_ms: u64,
    expires_ms: u64,
    keys: JwkSet,
}

#[derive(Serialize)]
struct Record<'a> {
    issuer: &'a str,
    issued_ms: u64,
    expires_ms: u64,
    keys: &'a JwkSet,
}

impl JwksCache {
    pub(crate) fn new(backend: Arc<dyn Cache>, issuer: &str) -> Self {
        Self {
            backend,
            issuer: issuer.to_owned(),
            key: format!("spitzli:oidc:jwks:v1:{issuer}"),
            local: RwLock::new(None),
            retry_after: Mutex::new(None),
            warn_after: std::sync::Mutex::new(None),
        }
    }

    pub(crate) async fn resolve<Fut: Future<Output = Result<JwkSet>>>(
        &self,
        load: impl FnOnce() -> Fut,
    ) -> Result<Arc<JwkSet>> {
        if let Some(keys) = self.local() {
            return Ok(keys);
        }
        let mut retry_after = self.retry_after.lock().await;
        if let Some(keys) = self.local() {
            return Ok(keys);
        }
        if retry_after.is_some_and(|deadline| Instant::now() < deadline) {
            return Err(FailureCode::Unavailable.into());
        }
        match self.backend.get(&self.key, MAX_ENTRY_BYTES).await {
            Ok(Some(data)) => {
                if let Some(entry) = now_ms().and_then(|now| decode(&self.issuer, &data, now))
                    && let Some(keys) = self.remember(entry.keys, entry.issued_ms, entry.expires_ms)
                {
                    return Ok(keys);
                }
                self.warn("get", "invalid_record");
            }
            Ok(None) => {}
            Err(error) => self.warn("get", error.code()),
        }
        let keys = match load().await {
            Ok(keys) if valid_key_count(&keys) => keys,
            Ok(_) => {
                *retry_after = Some(Instant::now() + REFRESH_BACKOFF);
                return Err(FailureCode::Unavailable.into());
            }
            Err(error) => {
                *retry_after = Some(Instant::now() + REFRESH_BACKOFF);
                return Err(error);
            }
        };
        *retry_after = None;
        self.store(keys).await
    }

    fn local(&self) -> Option<Arc<JwkSet>> {
        let now = now_ms()?;
        let local = self.local.read().ok()?;
        local
            .as_ref()
            .filter(|entry| {
                entry.issued_ms <= now && now < entry.expires_ms && Instant::now() < entry.deadline
            })
            .map(|entry| Arc::clone(&entry.keys))
    }

    fn remember(&self, keys: JwkSet, issued_ms: u64, expires_ms: u64) -> Option<Arc<JwkSet>> {
        let now = now_ms()?;
        if now < issued_ms || now >= expires_ms {
            return None;
        }
        let keys = Arc::new(keys);
        let deadline = Instant::now() + Duration::from_millis(expires_ms - now);
        *self.local.write().ok()? = Some(Local {
            keys: Arc::clone(&keys),
            issued_ms,
            expires_ms,
            deadline,
        });
        Some(keys)
    }

    pub(crate) async fn store(&self, keys: JwkSet) -> Result<Arc<JwkSet>> {
        let issued_ms = now_ms().ok_or(FailureCode::Unavailable)?;
        let expires_ms = issued_ms
            .checked_add(TTL.as_millis() as u64)
            .ok_or(FailureCode::Unavailable)?;
        let keys = self
            .remember(keys, issued_ms, expires_ms)
            .ok_or(FailureCode::Unavailable)?;
        let record = Record {
            issuer: &self.issuer,
            issued_ms,
            expires_ms,
            keys: &keys,
        };
        if let Ok(payload) = serde_json::to_vec(&record)
            && payload.len() <= MAX_ENTRY_BYTES
            && let Err(error) = self.backend.put(&self.key, payload, TTL).await
        {
            self.warn("put", error.code());
        }
        Ok(keys)
    }

    fn warn(&self, operation: &'static str, error: &'static str) {
        let now = Instant::now();
        if let Ok(mut next) = self.warn_after.lock()
            && next.is_none_or(|deadline| now >= deadline)
        {
            *next = Some(now + WARN_INTERVAL);
            drop(next);
            tracing::warn!(
                component = "jwks_cache",
                operation,
                error,
                "JWKS cache operation failed"
            );
        }
    }
}

fn now_ms() -> Option<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

fn valid_key_count(keys: &JwkSet) -> bool {
    (1..=64).contains(&keys.keys.len())
}

fn decode(issuer: &str, data: &[u8], now: u64) -> Option<Entry> {
    if data.len() > MAX_ENTRY_BYTES {
        return None;
    }
    let entry: Entry = serde_json::from_slice(data).ok()?;
    let lifetime = Duration::from_millis(entry.expires_ms.checked_sub(entry.issued_ms)?);
    (entry.issuer == issuer
        && entry.issued_ms <= now
        && now < entry.expires_ms
        && lifetime <= TTL
        && valid_key_count(&entry.keys))
    .then_some(entry)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn test_keys() -> JwkSet {
        serde_json::from_str(r#"{"keys":[{"kty":"RSA","n":"AQ","e":"AQAB","kid":"test"}]}"#)
            .unwrap()
    }

    #[test]
    fn cached_keys_must_match_issuer_and_freshness() {
        let issuer = "https://issuer.example";
        let keys = test_keys();
        let mut entry = Record {
            issuer,
            issued_ms: 10,
            expires_ms: 110,
            keys: &keys,
        };
        let data = serde_json::to_vec(&entry).unwrap();
        assert!(decode(issuer, &data, 11).is_some());
        assert!(decode("https://other.example", &data, 11).is_none());
        assert!(decode(issuer, &data, 9).is_none());
        assert!(decode(issuer, &data, 110).is_none());
        assert!(decode(issuer, b"invalid", 11).is_none());
        assert!(decode(issuer, &vec![b' '; MAX_ENTRY_BYTES + 1], 11).is_none());
        entry.expires_ms = 9;
        assert!(decode(issuer, &serde_json::to_vec(&entry).unwrap(), 11).is_none());
        entry.expires_ms = entry.issued_ms + TTL.as_millis() as u64;
        assert!(decode(issuer, &serde_json::to_vec(&entry).unwrap(), 11).is_some());
        entry.expires_ms = 31_000;
        assert!(decode(issuer, &serde_json::to_vec(&entry).unwrap(), 11).is_none());
    }

    struct Offline;

    #[async_trait::async_trait]
    impl Cache for Offline {
        async fn get(
            &self,
            _: &str,
            _: usize,
        ) -> std::result::Result<Option<Vec<u8>>, cache::Error> {
            Err(cache::Error::Unavailable)
        }

        async fn put(
            &self,
            _: &str,
            _: Vec<u8>,
            _: Duration,
        ) -> std::result::Result<(), cache::Error> {
            Err(cache::Error::Unavailable)
        }

        async fn delete(&self, _: &str) -> std::result::Result<(), cache::Error> {
            Err(cache::Error::Unavailable)
        }
    }

    #[tokio::test]
    async fn concurrent_callers_share_the_issuer_fallback_and_failure_backoff() {
        for available in [true, false] {
            let cache = JwksCache::new(Arc::new(Offline), "https://issuer.example");
            let calls = AtomicUsize::new(0);
            let load = || async {
                calls.fetch_add(1, Ordering::Relaxed);
                tokio::task::yield_now().await;
                if available {
                    Ok(test_keys())
                } else {
                    Err(FailureCode::Unavailable.into())
                }
            };
            let (first, second, third) = tokio::join!(
                cache.resolve(load),
                cache.resolve(load),
                cache.resolve(load)
            );
            assert_eq!(calls.load(Ordering::Relaxed), 1);
            for result in [first, second, third] {
                assert_eq!(result.is_ok(), available);
            }
        }
    }

    #[test]
    fn local_copy_keeps_the_shared_records_expiration() {
        let cache = JwksCache::new(Arc::new(Offline), "https://issuer.example");
        let now = now_ms().unwrap();
        assert!(
            cache
                .remember(test_keys(), now - 29_000, now + 500)
                .is_some()
        );
        let slot = cache.local.read().unwrap();
        let local = slot.as_ref().unwrap();
        assert_eq!(local.expires_ms, now + 500);
        assert!(
            local.deadline.saturating_duration_since(Instant::now()) <= Duration::from_millis(500)
        );
    }
}
