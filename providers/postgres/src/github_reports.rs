use crate::pool_error;
use crate::sql_error;
use deadpool_postgres::Pool;
pub(super) use spitzli_storage::github_reports::*;

use crate::{
    domain::{Project, Result},
    storage::github_reporting::ReportTarget,
};

use super::{bind_project, runtime_pool};

pub struct PostgresGithubReports {
    pool: Pool,
}

impl PostgresGithubReports {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        Ok(Self {
            pool: runtime_pool(dsn, "spitzli_reporter").await?,
        })
    }
}

#[async_trait::async_trait]
impl ReportStore for PostgresGithubReports {
    async fn claim(&self, project: Project, target: &ReportTarget) -> Result<Option<ReportJob>> {
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        bind_project(&tx, Some(&project)).await?;
        let row = tx.query_opt(
            "WITH ready AS (
                SELECT r.build, b.commit_hash, b.state AS check_wanted,
                       CASE o.state WHEN 3 THEN 3 WHEN 4 THEN 4 ELSE 2 END AS deploy_wanted,
                       r.check_state <> b.state AND r.check_retry_at <= now() AS wants_check
                FROM github_build_reports r
                JOIN app_builds b ON (b.project,b.id) = (r.project,r.build)
                LEFT JOIN operations o ON (o.project,o.app,o.id) = (b.project,b.app,b.operation)
                WHERE r.project=$1 AND r.binding_sha256=$2 AND b.app=$3
                  AND r.lease_until <= now()
                  AND (r.check_state NOT IN (3,4) OR (r.check_state=3 AND r.deployment_state NOT IN (3,4)))
                  AND ((r.check_state <> b.state AND r.check_retry_at <= now()) OR
                       (o.id IS NOT NULL AND r.deployment_retry_at <= now() AND
                       r.deployment_state <> CASE o.state WHEN 3 THEN 3 WHEN 4 THEN 4 ELSE 2 END))
                ORDER BY r.lease_until, r.build
                LIMIT 1 FOR UPDATE OF r SKIP LOCKED
             )
             UPDATE github_build_reports r
             SET lease_until=now()+interval '90 seconds', fence=r.fence+1,
                 retry_attempts=r.retry_attempts+CASE
                     WHEN (ready.wants_check AND r.check_retry_pending)
                       OR (NOT ready.wants_check AND r.deployment_retry_pending)
                     THEN 1 ELSE 0 END
             FROM ready
             WHERE r.project=$1 AND r.build=ready.build
             RETURNING r.build, r.fence, ready.commit_hash, ready.wants_check,
                       CASE WHEN ready.wants_check THEN ready.check_wanted ELSE ready.deploy_wanted END,
                       CASE WHEN ready.wants_check THEN r.check_id ELSE r.deployment_id END",
            &[&project.0, &target.fingerprint, &target.app],
        ).await.map_err(sql_error)?;
        tx.commit().await.map_err(sql_error)?;
        row.map(|row| {
            Ok(ReportJob {
                project,
                build: row.try_get(0).map_err(sql_error)?,
                fence: row.try_get(1).map_err(sql_error)?,
                commit: row.try_get(2).map_err(sql_error)?,
                kind: if row.try_get(3).map_err(sql_error)? {
                    ReportKind::Check
                } else {
                    ReportKind::Deployment
                },
                state: row.try_get(4).map_err(sql_error)?,
                remote_id: row.try_get(5).map_err(sql_error)?,
            })
        })
        .transpose()
    }

    async fn complete(&self, job: &ReportJob, remote_id: Option<i64>) -> Result<bool> {
        let statement = match job.kind {
            ReportKind::Check => {
                "UPDATE github_build_reports SET check_id=coalesce($3,check_id),
                 check_state=CASE WHEN $3 IS NULL THEN check_state ELSE $4 END, lease_until=now(),
                 check_retry_at=CASE WHEN $3 IS NULL THEN now()+interval '90 seconds' ELSE now() END,
                 check_retry_pending=($3 IS NULL),
                 failed_attempts=failed_attempts+CASE WHEN $3 IS NULL THEN 1 ELSE 0 END
                 WHERE project=$1 AND build=$2 AND fence=$5 AND lease_until>now()"
            }
            ReportKind::Deployment => {
                "UPDATE github_build_reports SET deployment_id=coalesce($3,deployment_id),
                 deployment_state=CASE WHEN $3 IS NULL THEN deployment_state ELSE $4 END, lease_until=now(),
                 deployment_retry_at=CASE WHEN $3 IS NULL THEN now()+interval '90 seconds' ELSE now() END,
                 deployment_retry_pending=($3 IS NULL),
                 failed_attempts=failed_attempts+CASE WHEN $3 IS NULL THEN 1 ELSE 0 END
                 WHERE project=$1 AND build=$2 AND fence=$5 AND lease_until>now()"
            }
        };
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        bind_project(&tx, Some(&job.project)).await?;
        let affected = tx
            .execute(
                statement,
                &[
                    &job.project.0,
                    &job.build,
                    &remote_id,
                    &job.state,
                    &job.fence,
                ],
            )
            .await
            .map_err(sql_error)?;
        tx.commit().await.map_err(sql_error)?;
        Ok(affected == 1)
    }
}
