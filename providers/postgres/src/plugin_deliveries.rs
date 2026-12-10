use deadpool_postgres::Pool;
use spitzli_storage::plugin_events::PendingEvent;
use std::time::Duration;
use wire::plugin_control::ReleaseRef;

pub struct PluginDeliveries(Pool);

pub struct Claim {
    pub subscription: i64,
    pub event: PendingEvent,
}

#[derive(Clone, Copy)]
pub enum Outcome {
    Acknowledged,
    Retry(Duration),
    Rejected,
}

impl PluginDeliveries {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        let pool = super::runtime_pool(dsn, "spitzli_event_dispatcher").await?;
        let permitted: bool = pool
            .get()
            .await?
            .query_one(
                "SELECT has_table_privilege('plugin_event_subscriptions','SELECT')
                AND has_table_privilege('plugin_event_deliveries','SELECT')
                AND has_column_privilege('plugin_event_deliveries','state','UPDATE')
                AND has_column_privilege('plugin_event_deliveries','completed_at','UPDATE')
                AND has_column_privilege('plugin_event_deliveries','attempt','UPDATE')
                AND has_column_privilege('plugin_event_deliveries','available_at','UPDATE')",
                &[],
            )
            .await?
            .try_get(0)?;
        anyhow::ensure!(
            permitted,
            "grant the dedicated plugin dispatcher privileges"
        );
        Ok(Self(pool))
    }

    pub async fn claim(
        &self,
        installation: &str,
        release: &ReleaseRef,
    ) -> anyhow::Result<Option<Claim>> {
        let db = self.0.get().await?;
        let params: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[
            &installation,
            &release.plugin_id,
            &release.version,
            &release.manifest_sha256,
        ];
        // A crash during the last attempt still leaves a terminal audit record
        // once its lease expires. A different release cannot consume or expire it.
        db.execute(
            "UPDATE plugin_event_deliveries d SET state='exhausted',completed_at=clock_timestamp()
             FROM plugin_event_subscriptions s
             WHERE s.id=d.subscription AND s.installation=$1 AND s.plugin_id=$2 AND s.version=$3
               AND s.manifest_sha256=$4 AND s.revoked_at IS NULL AND d.state='pending'
               AND d.attempt=8 AND d.available_at<=clock_timestamp()",
            params,
        )
        .await?;
        let row = db
            .query_opt(
                "WITH next AS (
               SELECT d.subscription,d.operation,s.project
               FROM plugin_event_deliveries d
               JOIN plugin_event_subscriptions s ON s.id=d.subscription
               WHERE s.installation=$1 AND s.plugin_id=$2 AND s.version=$3 AND s.manifest_sha256=$4
                 AND s.revoked_at IS NULL AND d.state='pending' AND d.attempt<8
                 AND d.available_at<=clock_timestamp()
               ORDER BY d.available_at,d.operation,d.subscription
               LIMIT 1 FOR UPDATE OF d SKIP LOCKED
             )
             UPDATE plugin_event_deliveries d
             SET attempt=d.attempt+1,available_at=clock_timestamp()+interval '30 seconds'
             FROM next WHERE (d.subscription,d.operation)=(next.subscription,next.operation)
             RETURNING d.subscription,d.operation,next.project,d.app,d.attempt,d.occurred_at",
                params,
            )
            .await?;
        row.map(|row| {
            Ok(Claim {
                subscription: row.try_get(0)?,
                event: PendingEvent {
                    operation: row.try_get(1)?,
                    project: row.try_get(2)?,
                    app: row.try_get(3)?,
                    attempt: i64::from(row.try_get::<_, i32>(4)?),
                    occurred_at: row.try_get(5)?,
                },
            })
        })
        .transpose()
    }

    /// The commit of this read admits an attempt. A later revocation cannot
    /// recall an already admitted RPC, but fences its database receipt.
    pub async fn admit(&self, claim: &Claim) -> anyhow::Result<bool> {
        Ok(self.0.get().await?.query_one(
            "SELECT EXISTS (
               SELECT 1 FROM plugin_event_deliveries d JOIN plugin_event_subscriptions s ON s.id=d.subscription
               WHERE d.subscription=$1 AND d.operation=$2 AND d.attempt=$3 AND s.revoked_at IS NULL
                 AND d.state='pending' AND d.available_at>clock_timestamp()
             )",
             &[&claim.subscription, &claim.event.operation, &i32::try_from(claim.event.attempt)?],
        ).await?.try_get(0)?)
    }

    pub async fn finish(&self, claim: &Claim, outcome: Outcome) -> anyhow::Result<bool> {
        let (state, delay) = match outcome {
            Outcome::Acknowledged => ("acknowledged", 0.0),
            Outcome::Rejected => ("rejected", 0.0),
            Outcome::Retry(_) if claim.event.attempt >= 8 => ("exhausted", 0.0),
            Outcome::Retry(delay) => ("pending", delay.as_secs_f64()),
        };
        let updated = self
            .0
            .get()
            .await?
            .execute(
                "UPDATE plugin_event_deliveries
             SET state=$4, completed_at=CASE WHEN $4='pending' THEN NULL ELSE clock_timestamp() END,
                 available_at=clock_timestamp()+make_interval(secs=>$5)
             WHERE subscription=$1 AND operation=$2 AND attempt=$3
               AND state='pending' AND available_at>clock_timestamp()",
                &[
                    &claim.subscription,
                    &claim.event.operation,
                    &i32::try_from(claim.event.attempt)?,
                    &state,
                    &delay,
                ],
            )
            .await?;
        Ok(updated == 1)
    }
}
