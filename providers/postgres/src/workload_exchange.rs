use crate::pool_error;
use crate::sql_error;
use spitzli_storage::pagination::PageRequest;
pub(super) use spitzli_storage::workload_exchange::*;
use std::time::Duration;

use wire::cloud::{self as w, FailureCode};

use super::{PostgresStore, app_from_row};
use crate::{
    domain::{Project, Result},
    identity::AccountActor,
};

#[async_trait::async_trait]
impl WorkloadExchangeStore for PostgresStore {
    async fn grant_workload_project(
        &self,
        account: &AccountActor,
        workspace: i64,
        binding: i64,
        project: Project,
        request_id: &str,
    ) -> Result<ProjectGrant> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), "account.workspaces", None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let outcome: i32 = tx
            .query_one(
                "SELECT public.grant_workload_project($1,$2,$3,$4)",
                &[&workspace, &binding, &project.0, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        match outcome {
            1 => {}
            -1 => return Err(FailureCode::NotFound.into()),
            0 => return Err(FailureCode::Busy.into()),
            _ => return Err(FailureCode::Unavailable.into()),
        }
        tx.commit().await.map_err(sql_error)?;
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

    async fn revoke_workload_project(
        &self,
        account: &AccountActor,
        workspace: i64,
        binding: i64,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), "account.workspaces", None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let exists: bool = tx
            .query_one(
                "SELECT public.revoke_workload_project($1,$2,$3)",
                &[&workspace, &binding, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        if !exists {
            return Err(FailureCode::NotFound.into());
        }
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            workspace,
            actor,
            binding,
            request_id,
            "workload project grant revoked"
        );
        Ok(())
    }

    async fn workload_exchange_audience(&self, target: ExchangeTarget) -> Result<String> {
        let database = self.pool.get().await.map_err(pool_error)?;
        database
            .query_one(
                "SELECT public.workload_exchange_audience($1,$2,$3)",
                &[&target.workspace, &target.provider, &target.binding],
            )
            .await
            .map_err(sql_error)?
            .try_get::<_, Option<String>>(0)
            .map_err(sql_error)?
            .ok_or_else(|| FailureCode::Unauthenticated.into())
    }

    async fn issue_workload_token(
        &self,
        target: ExchangeTarget,
        proof: VerifiedWorkload<'_>,
        token_hash: &[u8; 32],
        request_id: &str,
    ) -> Result<(i64, u64)> {
        let mut database = tokio::time::timeout(Duration::from_secs(1), self.pool.get())
            .await
            .map_err(|_| FailureCode::Unavailable)?
            .map_err(pool_error)?;
        let tx = tokio::time::timeout(Duration::from_millis(500), database.transaction())
            .await
            .map_err(|_| FailureCode::Unavailable)?
            .map_err(sql_error)?;
        // Dropping the transaction on timeout also rolls back the assertion's replay record.
        let (project, lifetime) = tokio::time::timeout(Duration::from_millis(1500), async {
            tx.batch_execute(
                "SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='1000ms'",
            )
            .await
            .map_err(sql_error)?;
            let row = tx.query_opt(
                "SELECT * FROM public.issue_workload_token($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
                &[
                    &target.workspace, &target.provider, &target.binding, &proof.audience,
                    &proof.repository_owner, &proof.repository, &proof.subject, &proof.expiry,
                    &&proof.assertion_hash[..], &&proof.assertion_id_hash[..], &&token_hash[..],
                    &request_id,
                ],
            ).await.map_err(sql_error)?.ok_or(FailureCode::Unauthenticated)?;
            let project: i64 = row.try_get(0).map_err(sql_error)?;
            let lifetime = u64::try_from(row.try_get::<_, i64>(1).map_err(sql_error)?)
                .map_err(|_| FailureCode::Unavailable)?;
            if project <= 0 || !(1..=120).contains(&lifetime) {
                return Err(FailureCode::Unavailable.into());
            }
            Ok::<_, crate::domain::Error>((project, lifetime))
        })
        .await
        .map_err(|_| FailureCode::Unavailable)??;
        tx.commit().await.map_err(sql_error)?;
        Ok((project, lifetime))
    }

    async fn workload_apps(
        &self,
        credential: WorkloadCredential<'_>,
        project: Project,
        page: PageRequest,
        request_id: &str,
    ) -> Result<w::AppPage> {
        let mut database = self.pool.get().await.map_err(pool_error)?;
        let tx = database.transaction().await.map_err(sql_error)?;
        let (workspace, service_account, binding, issuer): (i64, i64, Option<i64>, Option<i64>) =
            match credential {
                WorkloadCredential::Federated(token_hash) => {
                    let authority = tx
                        .query_opt(
                            "SELECT * FROM public.authorize_workload_app_list($1,$2)",
                            &[&&token_hash[..], &project.0],
                        )
                        .await
                        .map_err(sql_error)?
                        .ok_or(FailureCode::Unauthenticated)?;
                    let service_account =
                        authority.try_get("service_account_id").map_err(sql_error)?;
                    PostgresStore::bind_policy_subject(&tx, service_account, &project).await?;
                    tx.query_opt(
                        "SELECT id FROM projects WHERE id=$1 FOR SHARE",
                        &[&project.0],
                    )
                    .await
                    .map_err(sql_error)?;
                    PostgresStore::resolve_project_policy(
                        &tx,
                        service_account,
                        &project,
                        "apps.read",
                    )
                    .await?;
                    (
                        authority.try_get("workspace_id").map_err(sql_error)?,
                        service_account,
                        Some(authority.try_get("binding_id").map_err(sql_error)?),
                        None,
                    )
                }
                WorkloadCredential::Impersonated(token_hash) => {
                    let authority = tx
                        .query_opt(
                            "SELECT * FROM public.iam_authorize_service_account_read($1,$2)",
                            &[&&token_hash[..], &project.0],
                        )
                        .await
                        .map_err(sql_error)?
                        .ok_or(FailureCode::Unauthenticated)?;
                    let service_account =
                        authority.try_get("service_account_id").map_err(sql_error)?;
                    let issuer = authority.try_get("issuer").map_err(sql_error)?;
                    PostgresStore::bind_policy_subject(&tx, issuer, &project).await?;
                    PostgresStore::resolve_project_policy(&tx, issuer, &project, "apps.read")
                        .await?;
                    self.authorize_service_account_read(&tx, service_account, &project)
                        .await?;
                    (
                        authority.try_get("workspace_id").map_err(sql_error)?,
                        service_account,
                        None,
                        Some(issuer),
                    )
                }
            };
        let rows = tx
            .query(
                "SELECT * FROM apps WHERE project=$1 AND id>$2 AND state<>$3 ORDER BY id LIMIT $4",
                &[
                    &project.0,
                    &page.after,
                    &i32::from(w::ResourceState::Deleted),
                    &page.fetch_limit(),
                ],
            )
            .await
            .map_err(sql_error)?;
        let apps = rows
            .iter()
            .take(page.size())
            .map(|row| app_from_row(project, row))
            .collect::<Result<Vec<_>>>()?;
        let next_cursor = if rows.len() > page.size() {
            apps.last()
                .and_then(|app| app.id.as_ref())
                .map(|id| id.value.clone())
        } else {
            None
        };
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            workspace,
            service_account,
            ?binding,
            ?issuer,
            project = project.0,
            request_id,
            "workload apps listed"
        );
        Ok(w::AppPage { apps, next_cursor })
    }
}
