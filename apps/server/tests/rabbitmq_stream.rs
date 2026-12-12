#![cfg(feature = "rabbitmq")]

use std::{env, path::PathBuf, time::Duration};

use anyhow::Context as _;
use prost::Message as _;
use rabbitmq_queue_provider::{StreamOffset, StreamReader};
use tokio::time::timeout;
use wire::plugin_events::{AppProvisioned, Event};

#[tokio::test]
#[ignore = "requires the disposable Core event relay and RabbitMQ stream"]
async fn core_event_can_be_replayed_by_a_read_only_stream_consumer() -> anyhow::Result<()> {
    let path = PathBuf::from(env::var("SPITZLI_STREAM_READ_URI_FILE")?);
    let queue = env::var("SPITZLI_STREAM_QUEUE")?;
    let operation = env::var("SPITZLI_STREAM_OPERATION")?;
    let mut reader = StreamReader::open(&path, &queue, StreamOffset::First).await?;
    let delivery = timeout(Duration::from_secs(8), reader.next())
        .await??
        .context("Core event missing from the stream")?;
    assert_eq!(delivery.message.message_id, operation);
    assert_eq!(
        delivery.message.topic,
        "spitzli.plugin.events.v1.AppProvisioned"
    );
    let event = Event::decode(delivery.message.payload.as_slice())?;
    assert_eq!(event.event_id, operation);
    assert_eq!(
        event.scope.context("scope")?.target,
        Some(wire::plugin_control::scope::Target::ProjectId(env::var(
            "SPITZLI_STREAM_PROJECT"
        )?))
    );
    let payload = AppProvisioned::decode(event.payload.context("payload")?.value.as_slice())?;
    assert_eq!(payload.app_id, env::var("SPITZLI_STREAM_APP")?);
    assert_eq!(payload.operation_id, operation);

    let offset = delivery.offset;
    delivery.ack().await?;
    assert!(
        timeout(Duration::from_millis(200), reader.next())
            .await
            .is_err()
    );
    drop(reader);

    let mut replay = StreamReader::open(&path, &queue, StreamOffset::At(offset)).await?;
    let replayed = timeout(Duration::from_secs(8), replay.next())
        .await??
        .context("stream checkpoint could not be replayed")?;
    assert_eq!(replayed.offset, offset);
    assert_eq!(replayed.message.message_id, operation);
    replayed.ack().await?;
    Ok(())
}
