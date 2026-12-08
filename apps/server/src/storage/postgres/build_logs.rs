use iam::BUILD_LOGS_READ;
use serde::Serialize;
use wire::cloud::FailureCode;

use crate::{
    domain::{App, Build, Project, Result},
    identity::{Actor, IdentityBinding},
};

use super::PostgresStore;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildLogView {
    request_id: String,
    finished: bool,
    text: Option<String>,
    truncated: bool,
}

impl PostgresStore {
    pub async fn read_build_log(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
        build: Build,
        request_id: String,
    ) -> Result<BuildLogView> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let principal = Self::bind_actor(&tx, actor, BUILD_LOGS_READ, Some(&project))
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let grant = tx
            .query_opt(
                "SELECT 1 FROM build_log_grants WHERE project=$1 AND app=$2 AND principal=$3",
                &[&project.0, &app.0, &principal],
            )
            .await?
            .is_some();
        if !self.iam.allows_build_logs(principal, app.0, grant) {
            return Err(FailureCode::Forbidden.into());
        }
        let row = tx.query_opt(
            "SELECT b.state IN (3,4) AS finished, l.text, l.truncated
             FROM app_builds b LEFT JOIN build_logs l ON (l.project,l.app,l.build)=(b.project,b.app,b.id)
             WHERE b.project=$1 AND b.app=$2 AND b.id=$3",
            &[&project.0, &app.0, &build.0],
        ).await?.ok_or(FailureCode::NotFound)?;
        let view = BuildLogView {
            request_id,
            finished: row.try_get("finished")?,
            text: row.try_get("text")?,
            truncated: row
                .try_get::<_, Option<bool>>("truncated")?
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
        .await?;
        tx.commit().await?;
        Ok(view)
    }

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
