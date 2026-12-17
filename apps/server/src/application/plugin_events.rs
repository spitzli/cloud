use spitzli_storage::plugin_events::{PendingEvent, PluginEventStore};
use std::time::Duration;

use prost::Message as _;
use provider::queue::Queue;
use tokio::sync::watch;
use wire::{
    plugin_events::{AppProvisioned, Event, Scope, scope::Target},
    queue::QueueMessage,
};

pub fn event(pending: &PendingEvent) -> Event {
    let message_id = pending.operation.to_string();
    Event {
        event_id: message_id.clone(),
        scope: Some(Scope {
            target: Some(Target::ProjectId(pending.project.to_string())),
        }),
        occurred_at: Some(prost_types::Timestamp {
            seconds: pending.occurred_at,
            nanos: 0,
        }),
        payload: Some(prost_types::Any {
            type_url: format!("type.googleapis.com/{TOPIC}"),
            value: AppProvisioned {
                app_id: pending.app.to_string(),
                operation_id: message_id,
            }
            .encode_to_vec(),
        }),
        context: Some(wire::provider_common::RequestContext {
            request_id: format!("{:032x}", pending.operation),
        }),
    }
}

const TOPIC: &str = "spitzli.plugin.events.v1.AppProvisioned";

fn message(pending: &PendingEvent) -> QueueMessage {
    let event = event(pending);
    QueueMessage {
        message_id: event.event_id.clone(),
        topic: TOPIC.into(),
        payload: event.encode_to_vec(),
    }
}
async fn deliver(
    store: &impl PluginEventStore,
    queue: &mut impl Queue,
) -> anyhow::Result<Duration> {
    let Some(pending) = store.claim().await? else {
        return Ok(Duration::from_millis(300));
    };
    let confirmation = queue.publish(&message(&pending)).await;
    let operation = pending.operation;
    let attempt = pending.attempt;
    let lease_current = store.finish(&pending, confirmation.is_ok()).await?;
    tracing::info!(
        event = "plugin_event_publish",
        event_id = operation,
        project = pending.project,
        request_id = format_args!("{operation:032x}"),
        attempt,
        broker_confirmed = confirmation.is_ok(),
        lease_current,
        "plugin event relay"
    );
    Ok(if confirmation.is_ok() {
        Duration::ZERO
    } else {
        Duration::from_secs(2)
    })
}

pub async fn run(
    store: impl PluginEventStore,
    mut queue: impl Queue,
    mut stop: watch::Receiver<()>,
) -> anyhow::Result<()> {
    loop {
        if stop.has_changed().unwrap_or(true) {
            return Ok(());
        }
        let delay = match deliver(&store, &mut queue).await {
            Ok(delay) if delay.is_zero() => continue,
            Ok(delay) => delay,
            Err(error) => {
                tracing::warn!(error = %error, "plugin event relay storage temporarily unavailable");
                Duration::from_secs(2)
            }
        };
        tokio::select! {
            _ = stop.changed() => return Ok(()),
            _ = tokio::time::sleep(delay) => {},
        }
    }
}
