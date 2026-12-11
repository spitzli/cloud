use std::time::Duration;

use cache_contract::Cache;
use redis::{
    Client,
    aio::{ConnectionManager, ConnectionManagerConfig},
};
use tokio::{sync::OnceCell, time::timeout};

const IO_TIMEOUT: Duration = Duration::from_millis(250);

pub struct DragonflyCache {
    client: Client,
    connection: OnceCell<ConnectionManager>,
}

impl DragonflyCache {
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

#[async_trait::async_trait]
impl Cache for DragonflyCache {
    async fn get(&self, key: &str, max_bytes: usize) -> Option<Vec<u8>> {
        // GETRANGE uses an inclusive end. A byte beyond the limit means a miss.
        let end = i64::try_from(max_bytes).ok()?;
        let data: Vec<u8> = timeout(IO_TIMEOUT, async {
            redis::cmd("GETRANGE")
                .arg(key)
                .arg(0)
                .arg(end)
                .query_async(&mut self.connection().await?)
                .await
        })
        .await
        .ok()?
        .ok()?;
        // GETRANGE returns an empty value for absent keys. Store only nonempty values.
        (!data.is_empty() && data.len() <= max_bytes).then_some(data)
    }

    async fn put(&self, key: &str, value: Vec<u8>, ttl: Duration) {
        let Ok(ttl_ms) = u64::try_from(ttl.as_millis()) else {
            return;
        };
        if value.is_empty() || ttl_ms == 0 {
            return;
        }
        let _: Result<redis::RedisResult<()>, _> = timeout(IO_TIMEOUT, async {
            redis::cmd("SET")
                .arg(key)
                .arg(value)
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
    fn connection_settings_require_auth_and_protect_remote_transport() {
        assert!(DragonflyCache::new("redis://127.0.0.1:6379/0").is_err());
        assert!(DragonflyCache::new("redis://:test@cache.example:6379/0").is_err());
        assert!(DragonflyCache::new("rediss://:test@cache.example:6379/0#insecure").is_err());
        assert!(DragonflyCache::new("redis://:test@127.0.0.1:6379/0").is_ok());
        assert!(DragonflyCache::new("rediss://:test@cache.example:6379/0").is_ok());
    }
}
