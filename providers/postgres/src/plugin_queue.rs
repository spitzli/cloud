//! Durable queue for trusted plugin-event infrastructure. Consumer credentials
//! can read events for every project and belong only in the system consumer.

use super::{cached::Cached as _, runtime_pool};
use anyhow::ensure;
use deadpool_postgres::Pool;
use provider::queue::{Publish, Queue, validate_message};
use std::time::Duration;
use wire::queue::QueueMessage;

pub struct PostgresQueue {
    pool: Pool,
}

impl PostgresQueue {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        let pool = runtime_pool(dsn, "spitzli_event_relay").await?;
        let permitted: bool = pool
            .get()
            .await?
            .query_one(
                "SELECT row_security_active('public.plugin_queue_messages')
               AND has_column_privilege('plugin_queue_messages','message_id','INSERT')
               AND has_column_privilege('plugin_queue_messages','topic','INSERT')
               AND has_column_privilege('plugin_queue_messages','payload','INSERT')
               AND has_column_privilege('plugin_queue_messages','payload_digest','INSERT')
               AND has_column_privilege('plugin_queue_messages','message_id','SELECT')
               AND has_column_privilege('plugin_queue_messages','topic','SELECT')
               AND has_column_privilege('plugin_queue_messages','payload_digest','SELECT')",
                &[],
            )
            .await?
            .try_get(0)?;
        ensure!(
            permitted,
            "grant the dedicated plugin queue publisher privileges"
        );
        Ok(Self { pool })
    }
}

impl Queue for PostgresQueue {
    fn publish<'a>(&'a mut self, message: &'a QueueMessage) -> Publish<'a> {
        Box::pin(async move {
            validate_message(message)?;
            let mut db = self.pool.get().await?;
            let tx = db.transaction().await?;
            tx.batch_execute("SET LOCAL synchronous_commit = on")
                .await?;
            let inserted = tx
                .execute(
                    "INSERT INTO plugin_queue_messages (message_id, topic, payload, payload_digest)
                 VALUES ($1,$2,$3,sha256($3)) ON CONFLICT (message_id) DO NOTHING",
                    &[&message.message_id, &message.topic, &message.payload],
                )
                .await?;
            if inserted == 0 {
                // Use a fresh statement snapshot after waiting for a competing insert.
                let identical: bool = tx
                    .query_one(
                        "SELECT topic=$2 AND payload_digest=sha256($3)
                     FROM plugin_queue_messages WHERE message_id=$1",
                        &[&message.message_id, &message.topic, &message.payload],
                    )
                    .await?
                    .try_get(0)?;
                ensure!(
                    identical,
                    "conflicting content for existing queue message ID"
                );
            }
            tx.commit().await?;
            Ok(())
        })
    }
}

pub struct PostgresQueueConsumer {
    pool: Pool,
}

pub struct Delivery {
    message: QueueMessage,
    attempt: i64,
}

impl Delivery {
    pub fn message(&self) -> &QueueMessage {
        &self.message
    }
}

impl PostgresQueueConsumer {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        let pool = runtime_pool(dsn, "spitzli_queue_consumer").await?;
        let permitted: bool = pool
            .get()
            .await?
            .query_one(
                "SELECT has_table_privilege('plugin_queue_messages','SELECT')
               AND has_column_privilege('plugin_queue_messages','available_at','UPDATE')
               AND has_column_privilege('plugin_queue_messages','attempt','UPDATE')
               AND has_column_privilege('plugin_queue_messages','leased','UPDATE')
               AND has_column_privilege('plugin_queue_messages','payload','UPDATE')",
                &[],
            )
            .await?
            .try_get(0)?;
        ensure!(
            permitted,
            "grant the dedicated plugin queue consumer privileges"
        );
        Ok(Self { pool })
    }

    /// Claims one message for 30 seconds. An expired lease can be claimed again.
    pub async fn claim(&self) -> anyhow::Result<Option<Delivery>> {
        let db = self.pool.get().await?;
        let row = db.query_opt_cached(
            "WITH next AS (
                 SELECT message_id FROM plugin_queue_messages
                 WHERE payload IS NOT NULL AND available_at<=clock_timestamp()
                 ORDER BY available_at,message_id LIMIT 1 FOR UPDATE SKIP LOCKED
             )
             UPDATE plugin_queue_messages AS m
             SET leased=true,attempt=m.attempt+1,available_at=clock_timestamp()+interval '30 seconds'
             FROM next WHERE m.message_id=next.message_id
             RETURNING m.message_id,m.topic,m.payload,m.attempt",
            &[],
        ).await?;
        row.map(|row| {
            Ok(Delivery {
                message: QueueMessage {
                    message_id: row.try_get(0)?,
                    topic: row.try_get(1)?,
                    payload: row.try_get(2)?,
                },
                attempt: row.try_get(3)?,
            })
        })
        .transpose()
    }

    /// Releases the payload and retains the deduplication identity after downstream processing.
    pub async fn ack(&self, delivery: &Delivery) -> anyhow::Result<bool> {
        let db = self.pool.get().await?;
        let affected = db
            .execute_cached(
                "UPDATE plugin_queue_messages SET leased=false,payload=NULL
             WHERE message_id=$1 AND attempt=$2 AND leased AND available_at>clock_timestamp()",
                &[&delivery.message.message_id, &delivery.attempt],
            )
            .await?;
        Ok(affected == 1)
    }

    /// Schedules redelivery. A stale delivery can neither ack nor delay another claim.
    pub async fn retry(&self, delivery: &Delivery, delay: Duration) -> anyhow::Result<bool> {
        let db = self.pool.get().await?;
        let affected = db
            .execute_cached(
                "UPDATE plugin_queue_messages
             SET leased=false, available_at=clock_timestamp()+make_interval(secs=>$3)
             WHERE message_id=$1 AND attempt=$2 AND leased AND available_at>clock_timestamp()",
                &[
                    &delivery.message.message_id,
                    &delivery.attempt,
                    &delay.as_secs_f64(),
                ],
            )
            .await?;
        Ok(affected == 1)
    }
}

#[cfg(test)]
mod tests;
