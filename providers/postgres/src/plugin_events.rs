use super::runtime_pool;
use deadpool_postgres::Pool;
use spitzli_storage::plugin_events::{PendingEvent, PluginEventStore};

pub struct PostgresPluginEvents {
    pool: Pool,
}
impl PostgresPluginEvents {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        let pool = runtime_pool(dsn, "spitzli_event_relay").await?;
        let db = pool.get().await?;
        let permitted: bool = db
            .query_one(
                "SELECT has_table_privilege('plugin_event_outbox', 'SELECT')
             AND has_table_privilege('plugin_event_outbox', 'DELETE')
             AND has_column_privilege('plugin_event_outbox', 'attempt', 'UPDATE')
             AND has_column_privilege('plugin_event_outbox', 'available_at', 'UPDATE')",
                &[],
            )
            .await?
            .try_get(0)?;
        anyhow::ensure!(
            permitted,
            "grant the dedicated plugin event relay outbox privileges"
        );
        drop(db);
        Ok(Self { pool })
    }
}
#[async_trait::async_trait]
impl PluginEventStore for PostgresPluginEvents {
    async fn claim(&self) -> anyhow::Result<Option<PendingEvent>> {
        let db = self.pool.get().await?;
        let row = db
            .query_opt(
                "WITH next AS (
                SELECT operation FROM plugin_event_outbox
                WHERE available_at<=clock_timestamp()
                ORDER BY available_at, operation
                LIMIT 1 FOR UPDATE SKIP LOCKED
            )
            UPDATE plugin_event_outbox AS item
            SET attempt=item.attempt+1, available_at=clock_timestamp()+interval '20 seconds'
            FROM next WHERE item.operation=next.operation
            RETURNING item.operation,item.project,item.app,item.attempt,
                      floor(extract(epoch from item.created_at))::bigint",
                &[],
            )
            .await?;
        row.map(|row| {
            Ok(PendingEvent {
                operation: row.try_get(0)?,
                project: row.try_get(1)?,
                app: row.try_get(2)?,
                attempt: row.try_get(3)?,
                occurred_at: row.try_get(4)?,
            })
        })
        .transpose()
    }

    async fn finish(&self, pending: &PendingEvent, confirmed: bool) -> anyhow::Result<bool> {
        let db = self.pool.get().await?;
        let operation = pending.operation;
        let attempt = pending.attempt;
        let affected = if confirmed {
            db.execute(
                "DELETE FROM plugin_event_outbox WHERE operation=$1 AND attempt=$2",
                &[&operation, &attempt],
            )
            .await?
        } else {
            let delay = 1_i32 << u32::try_from(attempt.clamp(1, 8))?;
            db.execute(
                "UPDATE plugin_event_outbox SET available_at=clock_timestamp()+make_interval(secs=>$3)
                 WHERE operation=$1 AND attempt=$2",
                &[&operation, &attempt, &f64::from(delay)],
            ).await?
        };
        Ok(affected == 1)
    }
}
