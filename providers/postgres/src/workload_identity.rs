use crate::pool_error;
use crate::sql_error;
pub(super) use spitzli_storage::workload_identity::*;
use wire::cloud::FailureCode;

use super::{PostgresStore, snowflake, workspace_members::require_workspace_owner};
use crate::{domain::Result, identity::AccountActor};

const ACCOUNT_ACTION: &str = "account.workspaces";

#[async_trait::async_trait]
impl WorkloadIdentityStore for PostgresStore {
    async fn list_workload_identity(
        &self,
        account: &AccountActor,
        workspace: i64,
        exchange_enabled: bool,
    ) -> Result<WorkloadIdentityCatalog> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection
            .build_transaction()
            .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
            .read_only(true)
            .start()
            .await
            .map_err(sql_error)?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        require_workspace_owner(&tx, workspace).await?;
        let service_accounts = tx.query(
            "SELECT id,name FROM workload_service_accounts WHERE workspace=$1 AND disabled_at IS NULL ORDER BY id",
            &[&workspace],
        ).await.map_err(sql_error)?.iter().map(|row| Ok(WorkloadServiceAccount {
            id: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(), name: row.try_get(1).map_err(sql_error)?, active: true,
        })).collect::<Result<_>>()?;
        let providers = tx.query(
            "SELECT id,name,audience FROM workload_identity_providers WHERE workspace=$1 AND disabled_at IS NULL ORDER BY id",
            &[&workspace],
        ).await.map_err(sql_error)?.iter().map(|row| Ok(WorkloadProvider::github(row.try_get(0).map_err(sql_error)?, row.try_get(1).map_err(sql_error)?, row.try_get(2).map_err(sql_error)?)))
            .collect::<Result<_>>()?;
        let bindings = tx.query(
            "SELECT b.id,b.service_account,b.provider,b.repository_owner_id,b.repository_id,b.subject,
                    g.project,CASE WHEN g.binding IS NOT NULL THEN g.disabled_at IS NULL END
             FROM workload_identity_bindings b LEFT JOIN workload_identity_grants g
                    ON (g.workspace,g.binding)=(b.workspace,b.id)
             WHERE b.workspace=$1 AND b.disabled_at IS NULL ORDER BY b.id",
            &[&workspace],
        ).await.map_err(sql_error)?.iter().map(|row| Ok(WorkloadBinding {
            id: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
            service_account: row.try_get::<_, i64>(1).map_err(sql_error)?.to_string(),
            provider: row.try_get::<_, i64>(2).map_err(sql_error)?.to_string(),
            repository_owner_id: row.try_get(3).map_err(sql_error)?, repository_id: row.try_get(4).map_err(sql_error)?, subject: row.try_get(5).map_err(sql_error)?, active: true,
            project: row.try_get::<_, Option<i64>>(6).map_err(sql_error)?.map(|project| project.to_string()),
            grant_active: row.try_get(7).map_err(sql_error)?,
        })).collect::<Result<_>>()?;
        Ok(WorkloadIdentityCatalog {
            exchange_enabled,
            service_accounts,
            providers,
            bindings,
        })
    }

    async fn create_workload_identity(
        &self,
        account: &AccountActor,
        workspace: i64,
        input: CreateWorkloadIdentity,
        request_id: &str,
    ) -> Result<WorkloadIdentity> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let owned: bool = tx
            .query_one("SELECT public.lock_owned_workspace($1)", &[&workspace])
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        if !owned {
            return Err(FailureCode::NotFound.into());
        }
        let id = snowflake::next(&tx).await?;
        let kind = input.kind().database();
        let (row, created) = match input {
            CreateWorkloadIdentity::ServiceAccount(name) => {
                let row = tx
                    .query_one(
                        "SELECT public.create_workload_service_account($1,$2,$3,$4)",
                        &[&workspace, &id, &name, &request_id],
                    )
                    .await
                    .map_err(sql_error)?;
                let item = WorkloadServiceAccount {
                    id: id.to_string(),
                    name,
                    active: true,
                };
                (row, WorkloadIdentity::ServiceAccount(item))
            }
            CreateWorkloadIdentity::Provider(name) => {
                let mut random = [0; 24];
                getrandom::fill(&mut random).map_err(|_| FailureCode::Unavailable)?;
                let audience = format!("urn:spitzli:workload:{}", hex::encode(random));
                let row = tx
                    .query_one(
                        "SELECT public.create_workload_identity_provider($1,$2,$3,$4,$5)",
                        &[&workspace, &id, &name, &audience, &request_id],
                    )
                    .await
                    .map_err(sql_error)?;
                (
                    row,
                    WorkloadIdentity::Provider(WorkloadProvider::github(id, name, audience)),
                )
            }
            CreateWorkloadIdentity::Binding(binding) => {
                let row = tx
                    .query_one(
                        "SELECT public.create_workload_identity_binding($1,$2,$3,$4,$5,$6,$7,$8)",
                        &[
                            &workspace,
                            &id,
                            &binding.service_account,
                            &binding.provider,
                            &binding.repository_owner_id,
                            &binding.repository_id,
                            &binding.subject,
                            &request_id,
                        ],
                    )
                    .await
                    .map_err(sql_error)?;
                let item = WorkloadBinding {
                    id: id.to_string(),
                    service_account: binding.service_account.to_string(),
                    provider: binding.provider.to_string(),
                    repository_owner_id: binding.repository_owner_id,
                    repository_id: binding.repository_id,
                    subject: binding.subject,
                    active: true,
                    project: None,
                    grant_active: None,
                };
                (row, WorkloadIdentity::Binding(item))
            }
        };
        match row.try_get::<_, i32>(0).map_err(sql_error)? {
            1 => {}
            0 => return Err(FailureCode::Busy.into()),
            -1 => return Err(FailureCode::NotFound.into()),
            -2 => return Err(FailureCode::QuotaExhausted.into()),
            _ => return Err(FailureCode::Unavailable.into()),
        }
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            workspace,
            actor,
            resource = id,
            kind,
            request_id,
            "workload identity resource created"
        );
        Ok(created)
    }

    async fn disable_workload_identity(
        &self,
        account: &AccountActor,
        workspace: i64,
        id: i64,
        kind: ResourceKind,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let kind = kind.database();
        let exists: bool = tx
            .query_one(
                "SELECT public.disable_workload_identity($1,$2,$3,$4)",
                &[&workspace, &id, &kind, &request_id],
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
            resource = id,
            kind,
            request_id,
            "workload identity resource disabled"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn github_conditions_are_exact_and_use_canonical_numeric_claims() {
        assert!(
            BindingInput::parse(
                "1",
                "2",
                "345".into(),
                "678".into(),
                "repo:spitzli/demo:ref:refs/heads/main".into()
            )
            .is_ok()
        );
        assert!(!github_id("01"));
        assert!(!github_id("+1"));
        assert!(!github_id("18446744073709551616"));
        assert!(
            BindingInput::parse(
                "1",
                "2",
                "345".into(),
                "678".into(),
                "repo:spitzli/*".into()
            )
            .is_err()
        );
        assert!(
            BindingInput::parse(
                "1",
                "2",
                "345".into(),
                "678".into(),
                "repo:spitzli/demo:bad subject".into()
            )
            .is_err()
        );
        assert!(CreateWorkloadIdentity::service_account("CI\nworker".into()).is_err());
    }
}
