use deadpool_postgres::Transaction;
use wire::cloud::{FailureCode, ResourceState};

use crate::{
    application::github_reports::ReportTarget,
    domain::{App, Project, Result},
    identity::Actor,
};

use super::PostgresStore;

const MANAGE: &str = "apps.update";
const READ: &str = "apps.read";

pub(crate) struct ConsoleTarget<'a> {
    pub project: Project,
    pub app: App,
    pub reporting: &'a ReportTarget,
}

pub(crate) struct ConsoleFlow<'a> {
    pub state_hash: &'a str,
    pub session_hash: &'a str,
}

impl PostgresStore {
    fn github_console_target(&self, project: Project, app: App) -> Result<ConsoleTarget<'_>> {
        let reporting = self
            .build_sources
            .as_ref()
            .and_then(|sources| sources.source(project))
            .and_then(|source| source.github_reporting())
            .filter(|target| target.app == app.0)
            .ok_or(FailureCode::OfferingUnavailable)?;
        Ok(ConsoleTarget {
            project,
            app,
            reporting,
        })
    }

    pub(crate) async fn github_console_link_target(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
    ) -> Result<ConsoleTarget<'_>> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        self.authorize_github_console(&tx, actor, project, app, MANAGE)
            .await?;
        self.github_console_target(project, app)
    }

    async fn authorize_github_console(
        &self,
        tx: &Transaction<'_>,
        actor: &Actor,
        project: Project,
        app: App,
        action: &str,
    ) -> Result<i64> {
        let principal = Self::bind_actor(tx, actor, action, Some(&project))
            .await?
            .ok_or(FailureCode::Forbidden)?;
        self.authorize(tx, principal, &project, action).await?;
        let read = "SELECT 1 FROM apps WHERE project=$1 AND id=$2 AND state<>$3";
        let write = "SELECT 1 FROM apps WHERE project=$1 AND id=$2 AND state<>$3 FOR UPDATE";
        tx.query_opt(
            if action == READ { read } else { write },
            &[&project.0, &app.0, &i32::from(ResourceState::Deleted)],
        )
        .await?
        .ok_or(FailureCode::NotFound)?;
        Ok(principal)
    }

    pub(crate) async fn github_console_linked(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
    ) -> Result<(bool, u64)> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        self.authorize_github_console(&tx, actor, project, app, READ)
            .await?;
        let target = self.github_console_target(project, app)?;
        let linked = tx.query_opt(
            "SELECT 1 FROM github_console_connections WHERE project=$1 AND app=$2 AND binding_sha256=$3",
            &[&project.0, &app.0, &target.reporting.fingerprint],
        ).await?.is_some();
        Ok((linked, target.reporting.github_ids().2))
    }

    pub(crate) async fn begin_github_console_link(
        &self,
        actor: &Actor,
        target: &ConsoleTarget<'_>,
        flow: &ConsoleFlow<'_>,
        verifier: &str,
        request: &str,
    ) -> Result<()> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let principal = self
            .authorize_github_console(&tx, actor, target.project, target.app, MANAGE)
            .await?;
        tx.execute(
            "INSERT INTO github_console_flows (project,app,principal,state_sha256,session_sha256,binding_sha256,verifier,request_id,expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '10 minutes')
             ON CONFLICT (project,app) DO UPDATE SET
                 principal=excluded.principal, state_sha256=excluded.state_sha256,
                 session_sha256=excluded.session_sha256, binding_sha256=excluded.binding_sha256,
                 verifier=excluded.verifier, request_id=excluded.request_id, expires_at=excluded.expires_at, claimed=false",
            &[&target.project.0,&target.app.0,&principal,&flow.state_hash,&flow.session_hash,&target.reporting.fingerprint,&verifier,&request],
        ).await?;
        tx.commit().await?;
        Ok(())
    }

    pub(crate) async fn claim_github_console_link(
        &self,
        actor: &Actor,
        target: &ConsoleTarget<'_>,
        flow: &ConsoleFlow<'_>,
    ) -> Result<(String, String)> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let principal = self
            .authorize_github_console(&tx, actor, target.project, target.app, MANAGE)
            .await?;
        let row = tx
            .query_opt(
                "UPDATE github_console_flows SET claimed=true
             WHERE project=$1 AND app=$2 AND principal=$3 AND state_sha256=$4 AND session_sha256=$5
               AND binding_sha256=$6 AND expires_at>now() AND NOT claimed
             RETURNING verifier, request_id",
                &[
                    &target.project.0,
                    &target.app.0,
                    &principal,
                    &flow.state_hash,
                    &flow.session_hash,
                    &target.reporting.fingerprint,
                ],
            )
            .await?
            .ok_or(FailureCode::Forbidden)?;
        tx.commit().await?;
        Ok((row.try_get(0)?, row.try_get(1)?))
    }

    pub(crate) async fn confirm_github_console_link(
        &self,
        actor: &Actor,
        target: &ConsoleTarget<'_>,
        flow: &ConsoleFlow<'_>,
    ) -> Result<()> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let principal = self
            .authorize_github_console(&tx, actor, target.project, target.app, MANAGE)
            .await?;
        let row = tx
            .query_opt(
                "DELETE FROM github_console_flows
             WHERE project=$1 AND app=$2 AND principal=$3 AND state_sha256=$4 AND session_sha256=$5
               AND binding_sha256=$6 AND expires_at>now() AND claimed RETURNING request_id",
                &[
                    &target.project.0,
                    &target.app.0,
                    &principal,
                    &flow.state_hash,
                    &flow.session_hash,
                    &target.reporting.fingerprint,
                ],
            )
            .await?
            .ok_or(FailureCode::Forbidden)?;
        tx.execute(
            "INSERT INTO github_console_connections (project,app,binding_sha256) VALUES ($1,$2,$3)
             ON CONFLICT (project,app) DO UPDATE SET binding_sha256=excluded.binding_sha256, verified_at=now()",
            &[&target.project.0,&target.app.0,&target.reporting.fingerprint],
        ).await?;
        let request: &str = row.try_get(0)?;
        audit_github_console(&tx, target, principal, "github.console.link", request).await?;
        tx.commit().await?;
        Ok(())
    }

    pub(crate) async fn unlink_github_console(
        &self,
        actor: &Actor,
        target: &ConsoleTarget<'_>,
        request: &str,
    ) -> Result<()> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let principal = self
            .authorize_github_console(&tx, actor, target.project, target.app, MANAGE)
            .await?;
        for statement in [
            "DELETE FROM github_console_flows WHERE project=$1 AND app=$2",
            "DELETE FROM github_console_connections WHERE project=$1 AND app=$2",
        ] {
            tx.execute(statement, &[&target.project.0, &target.app.0])
                .await?;
        }
        audit_github_console(&tx, target, principal, "github.console.unlink", request).await?;
        tx.commit().await?;
        Ok(())
    }
}

async fn audit_github_console(
    tx: &Transaction<'_>,
    target: &ConsoleTarget<'_>,
    principal: i64,
    action: &str,
    request: &str,
) -> Result<()> {
    tx.execute(
        "INSERT INTO audit (project,actor,action,request_id) VALUES ($1,$2,$3,$4)",
        &[&target.project.0, &principal, &action, &request],
    )
    .await?;
    tracing::info!(
        project = target.project.0,
        app = target.app.0,
        request_id = request,
        action,
        "GitHub Console connection updated"
    );
    Ok(())
}
