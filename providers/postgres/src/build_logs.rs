use crate::pool_error;
use crate::sql_error;
use iam::BUILD_LOGS_READ;
pub(super) use spitzli_storage::build_logs::*;
use wire::cloud::FailureCode;

use crate::{
    domain::{App, Build, Project, Result},
    identity::{Actor, IdentityBinding},
};

use super::PostgresStore;

impl PostgresStore {
    pub async fn change_build_log_grant(
        &self,
        project: Project,
        app: App,
        identity: IdentityBinding<'_>,
        enabled: bool,
    ) -> anyhow::Result<()> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let principal: i64 =
            super::workload_logs::log_grant_principal(&tx, project, app, identity).await?;
        let (sql, event) = if enabled {
            (
                "INSERT INTO build_log_grants (project,app,principal) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
                "granted",
            )
        } else {
            (
                "DELETE FROM build_log_grants WHERE project=$1 AND app=$2 AND principal=$3",
                "revoked",
            )
        };
        if tx.execute(sql, &[&project.0, &app.0, &principal]).await? != 0 {
            tx.execute(
                "INSERT INTO build_log_grant_audit (project,app,principal,event) VALUES ($1,$2,$3,$4)",
                &[&project.0, &app.0, &principal, &event],
            ).await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

#[async_trait::async_trait]
impl BuildLogStore for PostgresStore {
    async fn read_build_log(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
        build: Build,
        request_id: String,
    ) -> Result<BuildLogView> {
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        let principal = Self::bind_actor(&tx, actor, BUILD_LOGS_READ, Some(&project))
            .await?
            .ok_or(FailureCode::Forbidden)?;
        tx.query_opt(
            "SELECT id FROM projects WHERE id=$1 FOR SHARE",
            &[&project.0],
        )
        .await
        .map_err(sql_error)?;
        Self::resolve_project_policy(&tx, principal, &project, BUILD_LOGS_READ).await?;
        let grant = tx
            .query_opt(
                "SELECT 1 FROM build_log_grants WHERE project=$1 AND app=$2 AND principal=$3",
                &[&project.0, &app.0, &principal],
            )
            .await
            .map_err(sql_error)?
            .is_some();
        if !self.iam.allows_build_logs(principal, app.0, grant) {
            return Err(FailureCode::Forbidden.into());
        }
        let row = tx.query_opt(
            "SELECT b.state IN (3,4) AS finished, l.text, l.truncated
             FROM app_builds b LEFT JOIN build_logs l ON (l.project,l.app,l.build)=(b.project,b.app,b.id)
             WHERE b.project=$1 AND b.app=$2 AND b.id=$3",
            &[&project.0, &app.0, &build.0],
        ).await.map_err(sql_error)?.ok_or(FailureCode::NotFound)?;
        let view = BuildLogView {
            request_id,
            finished: row.try_get("finished").map_err(sql_error)?,
            text: row.try_get("text").map_err(sql_error)?,
            truncated: row
                .try_get::<_, Option<bool>>("truncated")
                .map_err(sql_error)?
                .unwrap_or_default(),
        };
        tx.execute(
            "INSERT INTO audit (project,actor,action,build,request_id) VALUES ($1,$2,$3,$4,$5)",
            &[
                &project.0,
                &principal,
                &BUILD_LOGS_READ,
                &build.0,
                &view.request_id,
            ],
        )
        .await
        .map_err(sql_error)?;
        tx.commit().await.map_err(sql_error)?;
        Ok(view)
    }
}
