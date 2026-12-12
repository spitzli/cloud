use std::sync::Arc;

use anyhow::ensure;
use redis::{
    AsyncConnectionConfig, Client, ProtocolVersion, PushKind, Value, aio::MultiplexedConnection,
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, watch},
    time::timeout,
};

use super::{DragonflyCache, IO_TIMEOUT};

const MAX_MESSAGE_BYTES: usize = 4096;
const MAX_PENDING: usize = 32;
const MAX_SUBSCRIPTIONS: usize = 32;

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
#[non_exhaustive]
pub enum PubSubError {
    #[error("invalid Pub/Sub topic or payload")]
    Invalid,
    #[error("Pub/Sub backend is unavailable")]
    Unavailable,
    #[error("Pub/Sub backend timed out")]
    Timeout,
    #[error("Pub/Sub subscription limit reached")]
    Busy,
    #[error("Pub/Sub subscription fell behind")]
    Lagged,
}

/// Ephemeral signals. Opening this role is independent of the Core cache.
pub struct DragonflyPubSub {
    publisher: DragonflyCache,
    subscriber: Client,
    prefix: String,
    subscriptions: Arc<Semaphore>,
}

impl DragonflyPubSub {
    pub fn new(
        url: &str,
        deployment: &str,
        plugin: &str,
        installation: &str,
    ) -> anyhow::Result<Self> {
        ensure!(
            [deployment, plugin, installation]
                .into_iter()
                .all(valid_name),
            "invalid Dragonfly Pub/Sub namespace"
        );
        let publisher = DragonflyCache::new(url)?;
        let connection = publisher.client.get_connection_info();
        let resp3 = connection
            .redis_settings()
            .clone()
            .set_protocol(ProtocolVersion::RESP3);
        let subscriber = Client::open(connection.clone().set_redis_settings(resp3))
            .map_err(|_| anyhow::anyhow!("invalid Dragonfly Pub/Sub connection"))?;
        Ok(Self {
            publisher,
            subscriber,
            prefix: format!("spitzli:pubsub:v1:{deployment}:{plugin}:{installation}:"),
            subscriptions: Arc::new(Semaphore::new(MAX_SUBSCRIPTIONS)),
        })
    }

    pub fn prefix(&self) -> &str {
        &self.prefix
    }

    /// The count describes listeners at publish time. It does not acknowledge consumption.
    pub async fn publish(&self, topic: &str, payload: &[u8]) -> Result<u64, PubSubError> {
        if payload.is_empty() || payload.len() > MAX_MESSAGE_BYTES {
            return Err(PubSubError::Invalid);
        }
        let channel = self.channel(topic)?;
        self.publisher
            .execute(redis::cmd("PUBLISH").arg(channel).arg(payload))
            .await
            .map_err(|error| match error {
                cache::Error::Timeout => PubSubError::Timeout,
                cache::Error::Overloaded => PubSubError::Busy,
                _ => PubSubError::Unavailable,
            })
    }

    /// Subscribe to exactly one name in this installation. The caller must
    /// authorize the requested topic before sharing this backend with handlers.
    pub async fn subscribe(&self, topic: &str) -> Result<DragonflySubscription, PubSubError> {
        let channel = self.channel(topic)?;
        let permit = Arc::clone(&self.subscriptions)
            .try_acquire_owned()
            .map_err(|_| PubSubError::Busy)?;
        let (sender, receiver) = mpsc::channel(MAX_PENDING);
        let (fault, status) = watch::channel(None);
        let expected = channel.clone();
        let config = AsyncConnectionConfig::new()
            .set_connection_timeout(Some(IO_TIMEOUT))
            .set_response_timeout(Some(IO_TIMEOUT))
            .set_push_sender(move |message: redis::PushInfo| -> Result<(), ()> {
                let error = match message.kind {
                    PushKind::Disconnection => Some(PubSubError::Unavailable),
                    PushKind::Message if fault.borrow().is_none() => {
                        match message.data.as_slice() {
                            [Value::BulkString(topic), Value::BulkString(payload)]
                                if topic == expected.as_bytes()
                                    && !payload.is_empty()
                                    && payload.len() <= MAX_MESSAGE_BYTES =>
                            {
                                sender
                                    .try_send(payload.clone())
                                    .err()
                                    .map(|_| PubSubError::Lagged)
                            }
                            _ => Some(PubSubError::Invalid),
                        }
                    }
                    _ => None,
                };
                if let Some(error) = error {
                    fault.send_if_modified(|current| {
                        if current.is_some() {
                            return false;
                        }
                        *current = Some(error);
                        true
                    });
                }
                Ok(())
            });
        let connection = timeout(IO_TIMEOUT, async {
            let mut connection = self
                .subscriber
                .get_multiplexed_async_connection_with_config(&config)
                .await?;
            connection.subscribe(channel).await?;
            Ok::<_, redis::RedisError>(connection)
        })
        .await
        .map_err(|_| PubSubError::Timeout)?
        .map_err(|error| {
            if error.is_timeout() {
                PubSubError::Timeout
            } else {
                PubSubError::Unavailable
            }
        })?;
        Ok(DragonflySubscription {
            connection: Some(connection),
            receiver,
            status,
            permit: Some(permit),
        })
    }

    fn channel(&self, topic: &str) -> Result<String, PubSubError> {
        if !valid_name(topic) {
            return Err(PubSubError::Invalid);
        }
        Ok(format!("{}{topic}", self.prefix))
    }
}

fn valid_name(name: &str) -> bool {
    name.as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        && name.len() <= 96
        && name.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_' | b'.')
        })
}

pub struct DragonflySubscription {
    connection: Option<MultiplexedConnection>,
    receiver: mpsc::Receiver<Vec<u8>>,
    status: watch::Receiver<Option<PubSubError>>,
    permit: Option<OwnedSemaphorePermit>,
}

impl DragonflySubscription {
    /// Overflow or disconnect terminates this subscription. Open a new
    /// subscription to resume receiving new signals.
    pub async fn recv(&mut self) -> Result<Vec<u8>, PubSubError> {
        if self.connection.is_none() {
            return Err(PubSubError::Unavailable);
        }
        let issue = *self.status.borrow();
        let result = if let Some(issue) = issue {
            Err(issue)
        } else {
            tokio::select! {
                biased;
                result = self.status.changed() => {
                    let _ = result;
                    Err(self.status.borrow().unwrap_or(PubSubError::Unavailable))
                }
                next = self.receiver.recv() => next.ok_or(PubSubError::Unavailable),
            }
        };
        if result.is_err() {
            self.connection.take();
            self.receiver.close();
            self.permit.take();
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[tokio::test]
    #[ignore = "requires the disposable Dragonfly fixture"]
    async fn pubsub_contract() -> anyhow::Result<()> {
        let url = std::env::var("SPITZLI_TEST_PUBSUB_URL")?;
        let source = DragonflyPubSub::new(&url, "test", "example.signal", "one")?;
        let neighbor = DragonflyPubSub::new(&url, "test", "example.signal", "two")?;
        assert_eq!(source.publish("updates", b"before subscribing").await?, 0);
        let mut subscription = source.subscribe("updates").await?;
        let mut isolated = neighbor.subscribe("updates").await?;
        assert!(
            timeout(Duration::from_millis(100), subscription.recv())
                .await
                .is_err()
        );
        assert_eq!(source.publish("updates", b"current").await?, 1);
        assert_eq!(
            timeout(Duration::from_secs(2), subscription.recv()).await??,
            b"current"
        );
        assert!(
            timeout(Duration::from_millis(100), isolated.recv())
                .await
                .is_err()
        );
        assert_eq!(
            source.publish("updates", &[0; MAX_MESSAGE_BYTES + 1]).await,
            Err(PubSubError::Invalid)
        );
        assert_eq!(
            source.publish("other:*", b"invalid").await,
            Err(PubSubError::Invalid)
        );

        for _ in 0..=MAX_PENDING {
            source.publish("updates", b"burst").await?;
        }
        let failure = timeout(Duration::from_secs(2), async {
            while subscription.status.borrow().is_none() {
                subscription.status.changed().await?;
            }
            Ok::<_, watch::error::RecvError>(())
        })
        .await?;
        failure?;
        assert_eq!(subscription.recv().await, Err(PubSubError::Lagged));
        let mut resumed = source.subscribe("updates").await?;
        assert_eq!(source.publish("updates", b"new subscription").await?, 1);
        assert_eq!(
            timeout(Duration::from_secs(2), resumed.recv()).await??,
            b"new subscription"
        );
        let client_id: u64 = redis::cmd("CLIENT")
            .arg("ID")
            .query_async(resumed.connection.as_mut().expect("active subscription"))
            .await?;
        let mut control = source
            .publisher
            .client
            .get_multiplexed_async_connection()
            .await?;
        let killed: u64 = redis::cmd("CLIENT")
            .arg("KILL")
            .arg("ID")
            .arg(client_id)
            .query_async(&mut control)
            .await?;
        assert_eq!(killed, 1);
        assert_eq!(
            timeout(Duration::from_secs(2), resumed.recv()).await?,
            Err(PubSubError::Unavailable)
        );
        let mut reconnected = source.subscribe("updates").await?;
        assert_eq!(source.publish("updates", b"after disconnect").await?, 1);
        assert_eq!(
            timeout(Duration::from_secs(2), reconnected.recv()).await??,
            b"after disconnect"
        );
        Ok(())
    }
}
