use crate::cached::Cached as _;
use crate::pool_error;
use crate::sql_error;
use iam::APP_LOGS_READ;
pub(super) use spitzli_storage::workload_logs::*;
use wire::cloud::{FailureCode, ResourceState};

use crate::{
    domain::{App, Project, Result},
    identity::{Actor, IdentityBinding},
};

use super::{PostgresStore, nonnegative};

impl PostgresStore {
    pub async fn change_workload_log_grant(
        &self,
        project: Project,
        app: App,
        identity: IdentityBinding<'_>,
        enabled: bool,
    ) -> anyhow::Result<()> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let principal = log_grant_principal(&tx, project, app, identity).await?;
        let (sql, event) = if enabled {
            (
                "INSERT INTO workload_log_grants (project,app,principal) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
                "granted",
            )
        } else {
            (
                "DELETE FROM workload_log_grants WHERE project=$1 AND app=$2 AND principal=$3",
                "revoked",
            )
        };
        if tx.execute(sql, &[&project.0, &app.0, &principal]).await? != 0 {
            tx.execute(
                "INSERT INTO workload_log_grant_audit (project,app,principal,event) VALUES ($1,$2,$3,$4)",
                &[&project.0, &app.0, &principal, &event],
            ).await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

pub(super) async fn log_grant_principal(
    tx: &deadpool_postgres::Transaction<'_>,
    project: Project,
    app: App,
    identity: IdentityBinding<'_>,
) -> anyhow::Result<i64> {
    let principal: i64 = tx
        .query_opt(
            "SELECT principal FROM identities WHERE issuer=$1 AND subject=$2",
            &[&identity.issuer(), &identity.subject()],
        )
        .await?
        .ok_or_else(|| anyhow::anyhow!("identity is not bound to a Cloud principal"))?
        .try_get(0)?;
    anyhow::ensure!(
        tx.query_opt(
            "SELECT id FROM apps WHERE project=$1 AND id=$2 FOR KEY SHARE",
            &[&project.0, &app.0],
        )
        .await?
        .is_some(),
        "app does not exist in this project",
    );
    Ok(principal)
}

#[async_trait::async_trait]
impl WorkloadLogStore for PostgresStore {
    async fn workload_log_target(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
        access: Option<(&str, &str)>,
    ) -> Result<LogTarget> {
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        let principal = Self::bind_actor(&tx, actor, APP_LOGS_READ, Some(&project))
            .await?
            .ok_or(FailureCode::Forbidden)?;
        tx.query_opt_cached(
            "SELECT id FROM projects WHERE id=$1 FOR SHARE",
            &[&project.0],
        )
        .await
        .map_err(sql_error)?;
        Self::resolve_project_policy(&tx, principal, &project, APP_LOGS_READ).await?;
        let grant = tx.query_opt_cached(
            "SELECT a.provider, a.generation, a.state, EXISTS (
                SELECT 1 FROM operations o WHERE (o.project,o.app,o.generation)=(a.project,a.id,a.generation)
                    AND o.action='apps.delete'
             ) AS deleting FROM apps a
             JOIN workload_log_grants g ON (a.project,a.id)=(g.project,g.app)
             WHERE a.project=$1 AND a.id=$2 AND g.principal=$3",
            &[&project.0, &app.0, &principal],
        ).await.map_err(sql_error)?;
        if !self.iam.allows_logs(principal, app.0, grant.is_some()) {
            return Err(FailureCode::Forbidden.into());
        }
        let row = grant.ok_or(FailureCode::Forbidden)?;
        let state: i32 = row.try_get("state").map_err(sql_error)?;
        if row.try_get::<_, bool>("deleting").map_err(sql_error)?
            || state == ResourceState::Deleted as i32
        {
            return Err(FailureCode::NotFound.into());
        }
        let generation: i64 = row.try_get("generation").map_err(sql_error)?;
        if let Some((request_id, mode)) = access {
            tx.execute_cached(
                "INSERT INTO workload_log_access (request_id,project,app,principal,generation,mode)
                 VALUES ($1,$2,$3,$4,$5,$6)",
                &[
                    &request_id,
                    &project.0,
                    &app.0,
                    &principal,
                    &generation,
                    &mode,
                ],
            )
            .await
            .map_err(sql_error)?;
        }
        let target = LogTarget {
            provider: row.try_get("provider").map_err(sql_error)?,
            generation: nonnegative(generation)?,
        };
        tx.commit().await.map_err(sql_error)?;
        Ok(target)
    }
}
