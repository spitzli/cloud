use std::time::Duration;

use cache::{Cache, Error, validate_key, validate_read, validate_write};
use redis::{AsyncConnectionConfig, Client, Cmd, FromRedisValue, aio::MultiplexedConnection};
use tokio::{
    sync::{Mutex, Semaphore},
    time::{Instant, timeout},
};

const IO_TIMEOUT: Duration = Duration::from_millis(250);
const CONNECT_COOLDOWN: Duration = Duration::from_secs(1);
const MAX_IN_FLIGHT: usize = 32;

pub struct DragonflyCache {
    client: Client,
    idle: std::sync::Mutex<Vec<MultiplexedConnection>>,
    admission: Semaphore,
    connect_after: Mutex<Option<Instant>>,
}

impl DragonflyCache {
    pub fn new(url: &str) -> anyhow::Result<Self> {
        let endpoint =
            url::Url::parse(url).map_err(|_| anyhow::anyhow!("invalid Dragonfly URL"))?;
        let is_unix = matches!(endpoint.scheme(), "redis+unix" | "unix");
        let local = matches!(endpoint.host_str(), Some("127.0.0.1" | "[::1]"));
        if is_unix {
            anyhow::ensure!(
                endpoint.host_str().is_none()
                    && endpoint.path().starts_with('/')
                    && endpoint.path().len() > 1
                    && endpoint.query().is_none()
                    && endpoint.fragment().is_none(),
                "Dragonfly Unix socket URL must use an absolute socket path"
            );
        } else {
            anyhow::ensure!(
                (endpoint.scheme() == "rediss" || (endpoint.scheme() == "redis" && local))
                    && endpoint.host_str().is_some()
                    && endpoint.query().is_none()
                    && endpoint.fragment().is_none(),
                "Dragonfly requires rediss://, redis:// on a loopback IP, or redis+unix://"
            );
            anyhow::ensure!(
                endpoint
                    .password()
                    .is_some_and(|password| !password.is_empty()),
                "Dragonfly requires an authenticated TCP connection"
            );
        }
        if endpoint.scheme() == "rediss" && rustls::crypto::CryptoProvider::get_default().is_none()
        {
            // The workspace enables more than one rustls provider via its HTTP and gRPC clients.
            let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        }
        let client = Client::open(endpoint.as_str())
            .map_err(|_| anyhow::anyhow!("invalid Dragonfly connection configuration"))?;
        Ok(Self {
            client,
            idle: std::sync::Mutex::new(Vec::new()),
            admission: Semaphore::new(MAX_IN_FLIGHT),
            connect_after: Mutex::new(None),
        })
    }

    async fn connection(&self) -> Result<MultiplexedConnection, Error> {
        let mut next = self.connect_after.lock().await;
        // A successful operation can return an idle connection while we wait.
        if let Some(connection) = self.idle.lock().map_err(|_| Error::Unavailable)?.pop() {
            return Ok(connection);
        }
        let now = Instant::now();
        if next.is_some_and(|deadline| now < deadline) {
            return Err(Error::Unavailable);
        }
        *next = Some(now + CONNECT_COOLDOWN);
        let config = AsyncConnectionConfig::new()
            .set_connection_timeout(Some(IO_TIMEOUT))
            .set_response_timeout(Some(IO_TIMEOUT))
            .set_pipeline_buffer_size(16)
            .set_concurrency_limit(16);
        let connection = self
            .client
            .get_multiplexed_async_connection_with_config(&config)
            .await
            .map_err(cache_error)?;
        *next = None;
        Ok(connection)
    }

    async fn execute<T: FromRedisValue>(&self, command: &Cmd) -> Result<T, Error> {
        let _permit = self
            .admission
            .try_acquire()
            .map_err(|_| Error::Overloaded)?;
        timeout(IO_TIMEOUT, async {
            let idle = self.idle.lock().map_err(|_| Error::Unavailable)?.pop();
            let mut connection = match idle {
                Some(connection) => connection,
                None => self.connection().await?,
            };
            // Only reuse a connection that completed the operation. Dropping
            // this sole handle on timeout or cancellation stops its driver.
            let reply = command
                .query_async(&mut connection)
                .await
                .map_err(cache_error)?;
            self.idle
                .lock()
                .map_err(|_| Error::Unavailable)?
                .push(connection);
            Ok(reply)
        })
        .await
        .map_err(|_| Error::Timeout)?
    }

    /// Atomically increments a fixed-window rate-limit counter via Lua (`EVALSHA` + `NOSCRIPT` fallback).
    /// Returns `Ok(true)` if allowed, `Ok(false)` if the limit is exceeded, or `Err` (fail-closed).
    pub async fn check_rate_limit(
        &self,
        key: &str,
        limit: u32,
        window_ms: u64,
    ) -> Result<bool, Error> {
        validate_key(key)?;
        const SCRIPT: &str = "local c=redis.call('INCR',KEYS[1]) if c==1 then redis.call('PEXPIRE',KEYS[1],ARGV[2]) end if c>tonumber(ARGV[1]) then return 0 end return 1";
        const SCRIPT_SHA1: &str = "4d4e5b7286cb40748e6f347eff6c5087afc0c6b6";
        let _permit = self
            .admission
            .try_acquire()
            .map_err(|_| Error::Overloaded)?;
        timeout(IO_TIMEOUT, async {
            let idle = self.idle.lock().map_err(|_| Error::Unavailable)?.pop();
            let mut connection = match idle {
                Some(connection) => connection,
                None => self.connection().await?,
            };
            let reply: Result<i64, redis::RedisError> = redis::cmd("EVALSHA")
                .arg(SCRIPT_SHA1)
                .arg(1)
                .arg(key)
                .arg(limit)
                .arg(window_ms)
                .query_async(&mut connection)
                .await;
            let allowed = match reply {
                Ok(value) => value,
                Err(error) if error.code() == Some("NOSCRIPT") => redis::cmd("EVAL")
                    .arg(SCRIPT)
                    .arg(1)
                    .arg(key)
                    .arg(limit)
                    .arg(window_ms)
                    .query_async(&mut connection)
                    .await
                    .map_err(cache_error)?,
                Err(error) => return Err(cache_error(error)),
            };
            self.idle
                .lock()
                .map_err(|_| Error::Unavailable)?
                .push(connection);
            Ok(allowed == 1)
        })
        .await
        .map_err(|_| Error::Timeout)?
    }
}

fn cache_error(error: redis::RedisError) -> Error {
    if error.is_timeout() {
        Error::Timeout
    } else {
        Error::Unavailable
    }
}

#[async_trait::async_trait]
impl Cache for DragonflyCache {
    async fn get(&self, key: &str, max_bytes: usize) -> Result<Option<Vec<u8>>, Error> {
        validate_read(key, max_bytes)?;
        // GETRANGE has an inclusive end. Read one extra byte to detect truncation.
        let data: Vec<u8> = self
            .execute(redis::cmd("GETRANGE").arg(key).arg(0).arg(max_bytes))
            .await?;
        if data.len() > max_bytes {
            return Err(Error::ValueTooLarge);
        }
        // GETRANGE returns an empty value for absent keys. Empty inserts are invalid.
        Ok((!data.is_empty()).then_some(data))
    }

    async fn put(&self, key: &str, value: Vec<u8>, ttl: Duration) -> Result<(), Error> {
        let ttl_ms = validate_write(key, value.len(), ttl)?;
        self.execute(redis::cmd("SET").arg(key).arg(value).arg("PX").arg(ttl_ms))
            .await
    }

    async fn delete(&self, key: &str) -> Result<(), Error> {
        validate_key(key)?;
        let _: u64 = self.execute(redis::cmd("DEL").arg(key)).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stalled_connection_is_bounded_and_admission_is_fail_fast() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cache = DragonflyCache::new(&format!(
            "redis://:test@{}/0",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let stalled = tokio::spawn(async move {
            let (_stream, _) = listener.accept().await.unwrap();
            std::future::pending::<()>().await;
        });
        let start = Instant::now();
        assert_eq!(cache.get("key", 32).await, Err(Error::Timeout));
        assert!(start.elapsed() < Duration::from_secs(2));
        let permits = cache
            .admission
            .acquire_many(MAX_IN_FLIGHT as u32)
            .await
            .unwrap();
        assert_eq!(cache.delete("key").await, Err(Error::Overloaded));
        drop(permits);
        assert_eq!(cache.get("key", 32).await, Err(Error::Unavailable));
        stalled.abort();
    }

    #[tokio::test]
    async fn cancelling_an_established_operation_closes_its_socket() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cache = DragonflyCache::new(&format!(
            "redis://:test@{}/0",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let (entered, pending) = tokio::sync::oneshot::channel();
        let peer = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(stream);
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                let count = line
                    .trim_end()
                    .strip_prefix('*')
                    .unwrap()
                    .parse::<usize>()
                    .unwrap();
                let mut is_get = false;
                for index in 0..count {
                    line.clear();
                    reader.read_line(&mut line).await.unwrap();
                    let length = line
                        .trim_end()
                        .strip_prefix('$')
                        .unwrap()
                        .parse::<usize>()
                        .unwrap();
                    let mut data = vec![0; length + 2];
                    reader.read_exact(&mut data).await.unwrap();
                    if index == 0 {
                        is_get = data[..length].eq_ignore_ascii_case(b"getrange");
                    }
                }
                if is_get {
                    entered.send(()).unwrap();
                    assert_eq!(reader.read(&mut [0]).await.unwrap(), 0);
                    break;
                }
                reader.get_mut().write_all(b"+OK\r\n").await.unwrap();
            }
        });
        let operation = tokio::spawn(async move { cache.get("key", 32).await });
        timeout(Duration::from_secs(2), pending)
            .await
            .unwrap()
            .unwrap();
        operation.abort();
        timeout(Duration::from_secs(2), peer)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn connection_settings_require_auth_and_protect_remote_transport() {
        assert!(DragonflyCache::new("redis://127.0.0.1:6379/0").is_err());
        assert!(DragonflyCache::new("redis://:test@cache.example:6379/0").is_err());
        assert!(DragonflyCache::new("rediss://:test@cache.example:6379/0#insecure").is_err());
        assert!(DragonflyCache::new("redis://:test@127.0.0.1:6379/0").is_ok());
        assert!(DragonflyCache::new("rediss://:test@cache.example:6379/0").is_ok());
        assert!(DragonflyCache::new("redis+unix://evil.example/tmp/dragonfly.sock").is_err());
        assert!(DragonflyCache::new("redis+unix:///").is_err());
        #[cfg(unix)]
        assert!(DragonflyCache::new("redis+unix:///run/dragonfly/dragonfly.sock").is_ok());
    }
}

pub mod pubsub;
