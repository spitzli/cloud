use std::time::Duration;

use serde::Serialize;
use wire::cloud::{self as w, FailureCode};

use super::{PostgresStore, app_from_row};
use crate::{
    domain::{Project, Result},
    identity::AccountActor,
};

#[derive(Clone, Copy)]
pub(crate) struct ExchangeTarget {
    pub(crate) workspace: i64,
    pub(crate) provider: i64,
    pub(crate) binding: i64,
}

pub(crate) struct VerifiedWorkload<'a> {
    pub(crate) audience: &'a str,
    pub(crate) repository_owner: &'a str,
    pub(crate) repository: &'a str,
    pub(crate) subject: &'a str,
    pub(crate) expiry: i64,
    pub(crate) assertion_hash: [u8; 32],
    pub(crate) assertion_id_hash: [u8; 32],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectGrant {
    project: String,
    scope: &'static str,
    active: bool,
}

impl PostgresStore {
    pub(crate) async fn grant_workload_project(
        &self,
        account: &AccountActor,
        workspace: i64,
        binding: i64,
        project: Project,
        request_id: &str,
    ) -> Result<ProjectGrant> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let actor = Self::bind_actor(&tx, account.actor(), "account.workspaces", None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let outcome: i32 = tx
            .query_one(
                "SELECT public.grant_workload_project($1,$2,$3,$4)",
                &[&workspace, &binding, &project.0, &request_id],
            )
            .await?
            .try_get(0)?;
        match outcome {
            1 => {}
            -1 => return Err(FailureCode::NotFound.into()),
            0 => return Err(FailureCode::Busy.into()),
            _ => return Err(FailureCode::Unavailable.into()),
        }
        tx.commit().await?;
        tracing::info!(
            workspace,
            actor,
            binding,
            project = project.0,
            request_id,
            "workload project grant active"
        );
        Ok(ProjectGrant {
            project: project.0.to_string(),
            scope: "apps.read",
            active: true,
        })
    }

    pub(crate) async fn revoke_workload_project(
        &self,
        account: &AccountActor,
        workspace: i64,
        binding: i64,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let actor = Self::bind_actor(&tx, account.actor(), "account.workspaces", None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let exists: bool = tx
            .query_one(
                "SELECT public.revoke_workload_project($1,$2,$3)",
                &[&workspace, &binding, &request_id],
            )
            .await?
            .try_get(0)?;
        if !exists {
            return Err(FailureCode::NotFound.into());
        }
        tx.commit().await?;
        tracing::info!(
            workspace,
            actor,
            binding,
            request_id,
            "workload project grant revoked"
        );
        Ok(())
    }

    pub(crate) async fn workload_exchange_audience(
        &self,
        target: ExchangeTarget,
    ) -> Result<String> {
        let database = self.pool.get().await?;
        database
            .query_one(
                "SELECT public.workload_exchange_audience($1,$2,$3)",
                &[&target.workspace, &target.provider, &target.binding],
            )
            .await?
            .try_get::<_, Option<String>>(0)?
            .ok_or_else(|| FailureCode::Unauthenticated.into())
    }

    pub(crate) async fn issue_workload_token(
        &self,
        target: ExchangeTarget,
        proof: VerifiedWorkload<'_>,
        token_hash: &[u8; 32],
        request_id: &str,
    ) -> Result<(i64, u64)> {
        let mut database = tokio::time::timeout(Duration::from_secs(1), self.pool.get())
            .await
            .map_err(|_| FailureCode::Unavailable)??;
        let tx = tokio::time::timeout(Duration::from_millis(500), database.transaction())
            .await
            .map_err(|_| FailureCode::Unavailable)??;
        // Dropping the transaction on timeout also rolls back the assertion's replay record.
        let (project, lifetime) = tokio::time::timeout(Duration::from_millis(1500), async {
            tx.batch_execute(
                "SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='1000ms'",
            )
            .await?;
            let row = tx.query_opt(
                "SELECT * FROM public.issue_workload_token($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
                &[
                    &target.workspace, &target.provider, &target.binding, &proof.audience,
                    &proof.repository_owner, &proof.repository, &proof.subject, &proof.expiry,
                    &&proof.assertion_hash[..], &&proof.assertion_id_hash[..], &&token_hash[..],
                    &request_id,
                ],
            ).await?.ok_or(FailureCode::Unauthenticated)?;
            let project: i64 = row.try_get(0)?;
            let lifetime =
                u64::try_from(row.try_get::<_, i64>(1)?).map_err(|_| FailureCode::Unavailable)?;
            if project <= 0 || !(1..=120).contains(&lifetime) {
                return Err(FailureCode::Unavailable.into());
            }
            Ok::<_, crate::domain::Error>((project, lifetime))
        })
        .await
        .map_err(|_| FailureCode::Unavailable)??;
        tx.commit().await?;
        Ok((project, lifetime))
    }

    pub(crate) async fn workload_apps(
        &self,
        token_hash: &[u8; 32],
        project: Project,
        after: i64,
        request_id: &str,
    ) -> Result<w::AppPage> {
        const PAGE_SIZE: usize = 50;
        let mut database = self.pool.get().await?;
        let tx = database.transaction().await?;
        let authority = tx
            .query_opt(
                "SELECT * FROM public.authorize_workload_app_list($1,$2)",
                &[&&token_hash[..], &project.0],
            )
            .await?
            .ok_or(FailureCode::Unauthenticated)?;
        let workspace: i64 = authority.try_get("workspace_id")?;
        let service_account: i64 = authority.try_get("service_account_id")?;
        let binding: i64 = authority.try_get("binding_id")?;
        tx.query_one(
            "SELECT set_config('cloud.project',$1,true), set_config('cloud.principal',$2,true)",
            &[&project.0.to_string(), &service_account.to_string()],
        )
        .await?;
        let rows = tx
            .query(
                "SELECT * FROM apps WHERE project=$1 AND id>$2 AND state<>$3 ORDER BY id LIMIT 51",
                &[&project.0, &after, &i32::from(w::ResourceState::Deleted)],
            )
            .await?;
        let apps = rows
            .iter()
            .take(PAGE_SIZE)
            .map(|row| app_from_row(project, row))
            .collect::<Result<Vec<_>>>()?;
        let next_cursor = if rows.len() > PAGE_SIZE {
            apps.last()
                .and_then(|app| app.id.as_ref())
                .map(|id| id.value.clone())
        } else {
            None
        };
        tx.commit().await?;
        tracing::info!(
            workspace,
            service_account,
            binding,
            project = project.0,
            request_id,
            "workload apps listed"
        );
        Ok(w::AppPage { apps, next_cursor })
    }
}
