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
    pool: Pool,
}

impl PostgresJobStore {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        Ok(Self {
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
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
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
             RETURNING o.project,o.id,o.app,o.attempts,o.generation,o.action,o.state,o.provider_started,a.image,a.replicas,a.http_port,a.readiness_path").await?,
            &[&instance, &lease_seconds],
        ).await?;
        let Some(row) = row else {
            return Ok(None);
        };
        let job = Job {
            project: row.try_get("project")?,
            operation: row.try_get("id")?,
            app: row.try_get("app")?,
            attempt: row.try_get("attempts")?,
            generation: nonnegative(row.try_get::<_, i64>("generation")?)?,
            image: row.try_get("image")?,
            replicas: nonnegative(row.try_get::<_, i32>("replicas")?)?,
            http: super::app_http(&row)?.map(|(port, readiness_path)| wire::private::AppHttp {
                port,
                readiness_path,
            }),
            delete: row.try_get::<_, &str>("action")? == "apps.delete",
            provider_started: row.try_get("provider_started")?,
            reconciling: row.try_get::<_, i32>("state")?
                == i32::from(OperationState::OutcomeUnknown),
        };
        if !job.reconciling {
            append_event(&tx, job.project, job.operation).await?;
        }
        tx.commit().await?;
        Ok(Some(job))
    }

    async fn finish(&self, job: Job, completion: JobCompletion) -> Result<()> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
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
                .await?,
            &[&job.project],
        )
        .await?;
        let claimed_state = if job.reconciling {
            OperationState::OutcomeUnknown
        } else {
            OperationState::Running
        };
        let delay = seconds(retry_after)?;
        let changed = tx.execute(
            &tx.prepare_cached("UPDATE operations SET state=$4,failure=$5,lease_until=NULL,
                due=clock_timestamp()+make_interval(secs=>$6::int),provider_started=$7
             WHERE project=$1 AND id=$2 AND attempts=$3 AND state=$8 AND lease_until>clock_timestamp()").await?,
            &[&job.project, &job.operation, &job.attempt, &i32::from(state), &failure.map(i32::from),
                &delay, &provider_started, &i32::from(claimed_state)],
        ).await?;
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
                 WHERE project=$1 AND id=$2 AND generation=$3").await?,
                &[&job.project, &job.app, &i64::from(job.generation), &i32::from(resource.state), &resource.external_ref, &observed],
            ).await?;
            if changed == 0 {
                return Err(FailureCode::Unavailable.into());
            }
        }
        if state == OperationState::Succeeded && job.delete {
            tx.execute(
                &tx.prepare_cached("UPDATE projects SET reserved=reserved-1 WHERE id=$1")
                    .await?,
                &[&job.project],
            )
            .await?;
        }
        if !job.reconciling || state != OperationState::OutcomeUnknown {
            append_event(&tx, job.project, job.operation).await?;
        }
        tx.commit().await?;
        Ok(())
    }
}
