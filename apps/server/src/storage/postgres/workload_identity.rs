use serde::Serialize;
use wire::cloud::FailureCode;

use super::{PostgresStore, snowflake, workspace_members::require_workspace_owner};
use crate::{
    domain::{Error, Result},
    identity::AccountActor,
};

const ACCOUNT_ACTION: &str = "account.workspaces";
pub(crate) const GITHUB_ISSUER: &str = "https://token.actions.githubusercontent.com";

#[derive(Clone, Copy)]
pub(crate) enum ResourceKind {
    ServiceAccount,
    Provider,
    Binding,
}

impl ResourceKind {
    fn database(self) -> &'static str {
        match self {
            Self::ServiceAccount => "service-account",
            Self::Provider => "provider",
            Self::Binding => "binding",
        }
    }
}

pub(crate) enum CreateWorkloadIdentity {
    ServiceAccount(String),
    Provider(String),
    Binding(BindingInput),
}

impl CreateWorkloadIdentity {
    pub(crate) fn service_account(name: String) -> Result<Self> {
        Ok(Self::ServiceAccount(workload_name(name)?))
    }

    pub(crate) fn provider(name: String) -> Result<Self> {
        Ok(Self::Provider(workload_name(name)?))
    }

    fn kind(&self) -> ResourceKind {
        match self {
            Self::ServiceAccount(_) => ResourceKind::ServiceAccount,
            Self::Provider(_) => ResourceKind::Provider,
            Self::Binding(_) => ResourceKind::Binding,
        }
    }
}

fn workload_name(name: String) -> Result<String> {
    let name = name.trim();
    if !(1..=80).contains(&name.chars().count()) || name.chars().any(char::is_control) {
        return Err(Error::invalid("name"));
    }
    Ok(name.to_owned())
}

pub(crate) struct BindingInput {
    service_account: i64,
    provider: i64,
    repository_owner_id: String,
    repository_id: String,
    subject: String,
}

impl BindingInput {
    pub(crate) fn parse(
        service_account: &str,
        provider: &str,
        repository_owner_id: String,
        repository_id: String,
        subject: String,
    ) -> Result<Self> {
        let service_account =
            wire::id::parse(service_account).ok_or_else(|| Error::invalid("serviceAccount"))?;
        let provider = wire::id::parse(provider).ok_or_else(|| Error::invalid("provider"))?;
        if !github_id(&repository_owner_id) {
            return Err(Error::invalid("repositoryOwnerId"));
        }
        if !github_id(&repository_id) {
            return Err(Error::invalid("repositoryId"));
        }
        if !subject.starts_with("repo:")
            || !(6..=255).contains(&subject.len())
            || !subject
                .bytes()
                .all(|byte| byte.is_ascii_graphic() && byte != b'*')
        {
            return Err(Error::invalid("subject"));
        }
        Ok(Self {
            service_account,
            provider,
            repository_owner_id,
            repository_id,
            subject,
        })
    }
}

pub(crate) fn github_id(value: &str) -> bool {
    !value.starts_with('0')
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && value.parse::<u64>().is_ok()
}

#[derive(Serialize)]
pub(crate) struct WorkloadServiceAccount {
    id: String,
    name: String,
    active: bool,
}

#[derive(Serialize)]
pub(crate) struct WorkloadProvider {
    id: String,
    name: String,
    kind: &'static str,
    issuer: &'static str,
    audience: String,
    active: bool,
}

impl WorkloadProvider {
    fn github(id: i64, name: String, audience: String) -> Self {
        Self {
            id: id.to_string(),
            name,
            kind: "github-actions",
            issuer: GITHUB_ISSUER,
            audience,
            active: true,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkloadBinding {
    id: String,
    service_account: String,
    provider: String,
    repository_owner_id: String,
    repository_id: String,
    subject: String,
    active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    grant_active: Option<bool>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum WorkloadIdentity {
    ServiceAccount(WorkloadServiceAccount),
    Provider(WorkloadProvider),
    Binding(WorkloadBinding),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkloadIdentityCatalog {
    exchange_enabled: bool,
    service_accounts: Vec<WorkloadServiceAccount>,
    providers: Vec<WorkloadProvider>,
    bindings: Vec<WorkloadBinding>,
}

impl PostgresStore {
    pub(crate) async fn list_workload_identity(
        &self,
        account: &AccountActor,
        workspace: i64,
        exchange_enabled: bool,
    ) -> Result<WorkloadIdentityCatalog> {
        let mut connection = self.pool.get().await?;
        let tx = connection
            .build_transaction()
            .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
            .read_only(true)
            .start()
            .await?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        require_workspace_owner(&tx, workspace).await?;
        let service_accounts = tx.query(
            "SELECT id,name FROM workload_service_accounts WHERE workspace=$1 AND disabled_at IS NULL ORDER BY id",
            &[&workspace],
        ).await?.iter().map(|row| Ok(WorkloadServiceAccount {
            id: row.try_get::<_, i64>(0)?.to_string(), name: row.try_get(1)?, active: true,
        })).collect::<Result<_>>()?;
        let providers = tx.query(
            "SELECT id,name,audience FROM workload_identity_providers WHERE workspace=$1 AND disabled_at IS NULL ORDER BY id",
            &[&workspace],
        ).await?.iter().map(|row| Ok(WorkloadProvider::github(row.try_get(0)?, row.try_get(1)?, row.try_get(2)?)))
            .collect::<Result<_>>()?;
        let bindings = tx.query(
            "SELECT b.id,b.service_account,b.provider,b.repository_owner_id,b.repository_id,b.subject,
                    g.project,CASE WHEN g.binding IS NOT NULL THEN g.disabled_at IS NULL END
             FROM workload_identity_bindings b LEFT JOIN workload_identity_grants g
                    ON (g.workspace,g.binding)=(b.workspace,b.id)
             WHERE b.workspace=$1 AND b.disabled_at IS NULL ORDER BY b.id",
            &[&workspace],
        ).await?.iter().map(|row| Ok(WorkloadBinding {
            id: row.try_get::<_, i64>(0)?.to_string(),
            service_account: row.try_get::<_, i64>(1)?.to_string(),
            provider: row.try_get::<_, i64>(2)?.to_string(),
            repository_owner_id: row.try_get(3)?, repository_id: row.try_get(4)?, subject: row.try_get(5)?, active: true,
            project: row.try_get::<_, Option<i64>>(6)?.map(|project| project.to_string()),
            grant_active: row.try_get(7)?,
        })).collect::<Result<_>>()?;
        Ok(WorkloadIdentityCatalog {
            exchange_enabled,
            service_accounts,
            providers,
            bindings,
        })
    }

    pub(crate) async fn create_workload_identity(
        &self,
        account: &AccountActor,
        workspace: i64,
        input: CreateWorkloadIdentity,
        request_id: &str,
    ) -> Result<WorkloadIdentity> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let owned: bool = tx
            .query_one("SELECT public.lock_owned_workspace($1)", &[&workspace])
            .await?
            .try_get(0)?;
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
                    .await?;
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
                    .await?;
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
                    .await?;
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
        match row.try_get::<_, i32>(0)? {
            1 => {}
            0 => return Err(FailureCode::Busy.into()),
            -1 => return Err(FailureCode::NotFound.into()),
            -2 => return Err(FailureCode::QuotaExhausted.into()),
            _ => return Err(FailureCode::Unavailable.into()),
        }
        tx.commit().await?;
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

    pub(crate) async fn disable_workload_identity(
        &self,
        account: &AccountActor,
        workspace: i64,
        id: i64,
        kind: ResourceKind,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let kind = kind.database();
        let exists: bool = tx
            .query_one(
                "SELECT public.disable_workload_identity($1,$2,$3,$4)",
                &[&workspace, &id, &kind, &request_id],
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
