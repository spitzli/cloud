use crate::pool_error;
use crate::sql_error;
use std::time::Duration;

use deadpool_postgres::Pool;
use wire::cloud::{FailureCode, OperationState};

use super::{PostgresStore, append_event, migrations, nonnegative, open_pool, runtime_pool};
use crate::{
    domain::{Operation, Project, Result},
    storage::{Job, JobCompletion, JobStore},
};

impl PostgresStore {
    pub async fn reconcile_operation(
        dsn: &str,
        project: Project,
        operation: Operation,
        generation: u32,
        reason: &str,
    ) -> anyhow::Result<i64> {
        let reason = reason.trim();
        anyhow::ensure!(
            !reason.is_empty() && reason.chars().count() <= 512,
            "reason must be 1–512 characters"
        );
        let pool = open_pool(dsn)?;
        let db = pool.get().await?;
        migrations::verify(&**db).await?;
        let generation = i64::from(generation);
        let receipt = db
            .query_one(
                "SELECT public.reconcile_unknown_operation($1,$2,$3,$4)",
                &[&project.0, &operation.0, &generation, &reason],
            )
            .await?
            .try_get(0)?;
        tracing::info!(
            audit_id = receipt,
            project = project.0,
            operation = operation.0,
            generation,
            "provider observation requested"
        );
        Ok(receipt)
    }
}

pub struct PostgresJobStore {
    ids: super::snowflake::Ids,
    pool: Pool,
}

impl PostgresJobStore {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        Ok(Self {
            ids: super::snowflake::Ids::new(dsn)?,
            pool: runtime_pool(dsn, "spitzli_worker").await?,
        })
    }

    pub async fn configured_concurrency(&self) -> anyhow::Result<Option<usize>> {
        let db = self.pool.get().await?;
        let configured: Option<i32> = db
            .query_one("SELECT public.installation_worker_concurrency()", &[])
            .await?
            .try_get(0)?;
        match configured {
            Some(count) if (1..=8).contains(&count) => Ok(Some(count as usize)),
            Some(_) => anyhow::bail!("stored worker concurrency must be 1–8"),
            None => Ok(None),
        }
    }
}

fn seconds(value: Duration) -> Result<i32> {
    i32::try_from(value.as_secs()).map_err(|_| FailureCode::Unavailable.into())
}

#[async_trait::async_trait]
impl JobStore for PostgresJobStore {
    async fn claim(&self, instance: &str, lease_for: Duration) -> Result<Option<Job>> {
        let lease_seconds = seconds(lease_for)?;
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        let row = tx.query_opt(
            &tx.prepare_cached("WITH next AS (
                SELECT o.project, o.id FROM operations o
                JOIN apps a ON (a.project,a.id)=(o.project,o.app)
                WHERE a.provider=$1 AND (
                    (o.state=1 AND due<=now()) OR (o.state=2 AND lease_until<=now())
                    OR (o.state=5 AND due<=now() AND (lease_until IS NULL OR lease_until<=now()))
                )
                ORDER BY o.due,o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED
             )
             UPDATE operations o SET state=CASE WHEN o.state=5 THEN 5 ELSE 2 END,
                attempts=attempts+1, lease_until=clock_timestamp()+make_interval(secs=>$2::int)
             FROM next, apps a
             WHERE (o.project,o.id)=(next.project,next.id) AND (a.project,a.id)=(o.project,o.app)
             RETURNING o.project,o.id,o.app,o.attempts,o.generation,o.action,o.state,o.provider_started,o.traceparent,a.image,a.replicas,a.http_port,a.readiness_path").await.map_err(sql_error)?,
            &[&instance, &lease_seconds],
        ).await.map_err(sql_error)?;
        let Some(row) = row else {
            return Ok(None);
        };
        let job = Job {
            project: row.try_get("project").map_err(sql_error)?,
            operation: row.try_get("id").map_err(sql_error)?,
            app: row.try_get("app").map_err(sql_error)?,
            attempt: row.try_get("attempts").map_err(sql_error)?,
            generation: nonnegative(row.try_get::<_, i64>("generation").map_err(sql_error)?)?,
            image: row.try_get("image").map_err(sql_error)?,
            replicas: nonnegative(row.try_get::<_, i32>("replicas").map_err(sql_error)?)?,
            http: super::app_http(&row)?.map(|(port, readiness_path)| wire::hosting::AppHttp {
                port,
                readiness_path,
            }),
            delete: row.try_get::<_, &str>("action").map_err(sql_error)? == "apps.delete",
            provider_started: row.try_get("provider_started").map_err(sql_error)?,
            traceparent: row.try_get("traceparent").map_err(sql_error)?,
            reconciling: row.try_get::<_, i32>("state").map_err(sql_error)?
                == i32::from(OperationState::OutcomeUnknown),
        };
        if !job.reconciling {
            append_event(&self.ids, &tx, job.project, job.operation).await?;
        }
        tx.commit().await.map_err(sql_error)?;
        Ok(Some(job))
    }

    async fn finish(&self, job: Job, completion: JobCompletion) -> Result<()> {
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        let JobCompletion {
            state,
            failure,
            resource,
            provider_started,
            retry_after,
        } = completion;
        // Use the same project-before-resource lock order as admission.
        tx.query_one(
            &tx.prepare_cached("SELECT id FROM projects WHERE id=$1 FOR UPDATE")
                .await
                .map_err(sql_error)?,
            &[&job.project],
        )
        .await
        .map_err(sql_error)?;
        let claimed_state = if job.reconciling {
            OperationState::OutcomeUnknown
        } else {
            OperationState::Running
        };
        let delay = seconds(retry_after)?;
        let changed = tx.execute(
            &tx.prepare_cached("UPDATE operations SET state=$4,failure=$5,lease_until=NULL,
                due=clock_timestamp()+make_interval(secs=>$6::int),provider_started=$7
             WHERE project=$1 AND id=$2 AND attempts=$3 AND state=$8 AND lease_until>clock_timestamp()").await.map_err(sql_error)?,
            &[&job.project, &job.operation, &job.attempt, &i32::from(state), &failure.map(i32::from),
                &delay, &provider_started, &i32::from(claimed_state)],
        ).await.map_err(sql_error)?;
        if changed == 0 {
            return Ok(());
        }
        if let Some(resource) = resource {
            let observed = resource
                .external_ref
                .as_ref()
                .map(|_| i64::from(job.generation));
            let changed = tx.execute(
                &tx.prepare_cached("UPDATE apps SET state=$4, external_ref=COALESCE($5,external_ref), observed_generation=COALESCE($6,observed_generation)
                 WHERE project=$1 AND id=$2 AND generation=$3").await.map_err(sql_error)?,
                &[&job.project, &job.app, &i64::from(job.generation), &i32::from(resource.state), &resource.external_ref, &observed],
            ).await.map_err(sql_error)?;
            if changed == 0 {
                return Err(FailureCode::Unavailable.into());
            }
        }
        if state == OperationState::Succeeded && !job.delete {
            tx.execute(
                &tx.prepare_cached(
                    "INSERT INTO plugin_event_outbox (operation,project,app)
                    SELECT $1,$2,$3 WHERE public.should_emit_app_provisioned($2,$1,$3)
                    ON CONFLICT DO NOTHING",
                )
                .await
                .map_err(sql_error)?,
                &[&job.operation, &job.project, &job.app],
            )
            .await
            .map_err(sql_error)?;
        }
        if state == OperationState::Succeeded && job.delete {
            tx.execute(
                &tx.prepare_cached("UPDATE projects SET reserved=reserved-1 WHERE id=$1")
                    .await
                    .map_err(sql_error)?,
                &[&job.project],
            )
            .await
            .map_err(sql_error)?;
        }
        if !job.reconciling || state != OperationState::OutcomeUnknown {
            append_event(&self.ids, &tx, job.project, job.operation).await?;
        }
        tx.commit().await.map_err(sql_error)?;
        Ok(())
    }
}
