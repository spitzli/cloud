use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use jsonwebtoken::jwk::JwkSet;
use redis::{
    Client,
    aio::{ConnectionManager, ConnectionManagerConfig},
};
use serde::{Deserialize, Serialize};
use tokio::{sync::OnceCell, time::timeout};

use cache_contract::{JWKS_TTL, JwksCache};

const IO_TIMEOUT: Duration = Duration::from_millis(250);
const MAX_ENTRY_BYTES: usize = 70 * 1024;

pub struct DragonflyJwksCache {
    client: Client,
    connection: OnceCell<ConnectionManager>,
}

#[derive(Deserialize, Serialize)]
struct Entry {
    issuer: String,
    issued_ms: u64,
    expires_ms: u64,
    keys: JwkSet,
}

impl DragonflyJwksCache {
    pub fn new(url: &str) -> anyhow::Result<Self> {
        let endpoint =
            url::Url::parse(url).map_err(|_| anyhow::anyhow!("invalid Dragonfly URL"))?;
        let local = matches!(endpoint.host_str(), Some("127.0.0.1" | "[::1]"));
        anyhow::ensure!(
            (endpoint.scheme() == "rediss" || (endpoint.scheme() == "redis" && local))
                && endpoint.host_str().is_some()
                && endpoint.fragment().is_none(),
            "Dragonfly requires rediss:// or redis:// on a loopback IP"
        );
        anyhow::ensure!(
            endpoint
                .password()
                .is_some_and(|password| !password.is_empty()),
            "Dragonfly requires an authenticated connection"
        );
        if endpoint.scheme() == "rediss" && rustls::crypto::CryptoProvider::get_default().is_none()
        {
            // The workspace enables more than one rustls provider via its HTTP and gRPC clients.
            let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        }
        let client = Client::open(endpoint.as_str())
            .map_err(|_| anyhow::anyhow!("invalid Dragonfly connection configuration"))?;
        Ok(Self {
            client,
            connection: OnceCell::new(),
        })
    }

    async fn connection(&self) -> redis::RedisResult<ConnectionManager> {
        self.connection
            .get_or_try_init(|| async {
                let config = ConnectionManagerConfig::new()
                    .set_connection_timeout(Some(IO_TIMEOUT))
                    .set_response_timeout(Some(IO_TIMEOUT))
                    .set_number_of_retries(0);
                self.client.get_connection_manager_with_config(config).await
            })
            .await
            .cloned()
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

fn key(issuer: &str) -> String {
    format!("spitzli:oidc:jwks:v1:{issuer}")
}

fn decode(issuer: &str, data: &[u8], now: u64) -> Option<Arc<JwkSet>> {
    if data.len() > MAX_ENTRY_BYTES {
        return None;
    }
    let entry: Entry = serde_json::from_slice(data).ok()?;
    let lifetime = Duration::from_millis(entry.expires_ms.checked_sub(entry.issued_ms)?);
    (entry.issuer == issuer
        && entry.issued_ms <= now
        && now < entry.expires_ms
        && lifetime <= JWKS_TTL)
        .then(|| Arc::new(entry.keys))
}

#[async_trait::async_trait]
impl JwksCache for DragonflyJwksCache {
    async fn get(&self, issuer: &str) -> Option<Arc<JwkSet>> {
        let data: Vec<u8> = timeout(IO_TIMEOUT, async {
            redis::cmd("GETRANGE")
                .arg(key(issuer))
                .arg(0)
                .arg(MAX_ENTRY_BYTES)
                .query_async(&mut self.connection().await?)
                .await
        })
        .await
        .ok()?
        .ok()?;
        decode(issuer, &data, now_ms()?)
    }

    async fn put(&self, issuer: &str, keys: Arc<JwkSet>, ttl: Duration) {
        let ttl_ms = ttl.min(JWKS_TTL).as_millis() as u64;
        let Some(issued_ms) = now_ms() else {
            return;
        };
        let Some(expires_ms) = issued_ms.checked_add(ttl_ms) else {
            return;
        };
        if ttl_ms == 0 {
            return;
        }
        let Ok(payload) = serde_json::to_vec(&Entry {
            issuer: issuer.into(),
            issued_ms,
            expires_ms,
            keys: (*keys).clone(),
        }) else {
            return;
        };
        if payload.len() > MAX_ENTRY_BYTES {
            return;
        }
        let _: Result<redis::RedisResult<()>, _> = timeout(IO_TIMEOUT, async {
            redis::cmd("SET")
                .arg(key(issuer))
                .arg(payload)
                .arg("PX")
                .arg(ttl_ms)
                .query_async(&mut self.connection().await?)
                .await
        })
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_keys_must_match_issuer_and_freshness() {
        let issuer = "https://issuer.example";
        let mut entry = Entry {
            issuer: issuer.into(),
            issued_ms: 10,
            expires_ms: 110,
            keys: JwkSet { keys: Vec::new() },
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
        entry.expires_ms = entry.issued_ms + JWKS_TTL.as_millis() as u64;
        assert!(decode(issuer, &serde_json::to_vec(&entry).unwrap(), 11).is_some());
        entry.expires_ms = 31_000;
        assert!(decode(issuer, &serde_json::to_vec(&entry).unwrap(), 11).is_none());
    }

    #[test]
    fn connection_settings_require_auth_and_protect_remote_transport() {
        assert!(DragonflyJwksCache::new("redis://127.0.0.1:6379/0").is_err());
        assert!(DragonflyJwksCache::new("redis://:test@cache.example:6379/0").is_err());
        assert!(DragonflyJwksCache::new("rediss://:test@cache.example:6379/0#insecure").is_err());
        assert!(DragonflyJwksCache::new("redis://:test@127.0.0.1:6379/0").is_ok());
        assert!(DragonflyJwksCache::new("rediss://:test@cache.example:6379/0").is_ok());
    }
}
