use iam::{Role, WORKSPACE_PERMISSIONS};
use serde::Serialize;
use wire::cloud::FailureCode;

use super::{
    PostgresStore, snowflake,
    workspace_members::{last_owner_error, require_workspace_owner},
};
use crate::{
    domain::{Error, Result},
    identity::AccountActor,
};

const ACCOUNT_ACTION: &str = "account.workspaces";

pub(crate) struct RoleAssignment {
    pub(crate) predefined: Option<&'static str>,
    pub(crate) custom: Option<i64>,
    pub(crate) revision: Option<i32>,
}

impl RoleAssignment {
    pub(crate) fn parse(role: &str, revision: Option<i32>) -> Result<Self> {
        if let Some(role) = Role::from_database(role) {
            if revision.is_some() {
                return Err(Error::invalid("roleRevision"));
            }
            return Ok(Self {
                predefined: Some(role.id()),
                custom: None,
                revision: None,
            });
        }
        let id = wire::id::parse(role).ok_or_else(|| Error::invalid("role"))?;
        let revision = revision
            .filter(|value| *value > 0)
            .ok_or_else(|| Error::invalid("roleRevision"))?;
        Ok(Self {
            predefined: None,
            custom: Some(id),
            revision: Some(revision),
        })
    }
}

pub(crate) struct RoleDefinition {
    name: String,
    permissions: Vec<String>,
}

impl RoleDefinition {
    pub(crate) fn parse(name: String, mut permissions: Vec<String>) -> Result<Self> {
        let name = name.trim().to_owned();
        if !(1..=80).contains(&name.chars().count())
            || name.chars().any(char::is_control)
            || matches!(
                name.to_ascii_lowercase().as_str(),
                "owner" | "viewer" | "operator" | "deployer"
            )
        {
            return Err(Error::invalid("name"));
        }
        let count = permissions.len();
        if count == 0
            || count > WORKSPACE_PERMISSIONS.len()
            || permissions
                .iter()
                .any(|permission| !WORKSPACE_PERMISSIONS.contains(&permission.as_str()))
        {
            return Err(Error::invalid("permissions"));
        }
        permissions.sort_unstable();
        permissions.dedup();
        if permissions.len() != count {
            return Err(Error::invalid("permissions"));
        }
        Ok(Self { name, permissions })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceRole {
    id: String,
    name: String,
    permissions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<i32>,
    disabled: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoleCatalog {
    predefined: Vec<WorkspaceRole>,
    custom: Vec<WorkspaceRole>,
    available_permissions: &'static [&'static str],
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}

impl PostgresStore {
    pub(crate) async fn list_workspace_roles(
        &self,
        account: &AccountActor,
        workspace: i64,
        after: i64,
    ) -> Result<RoleCatalog> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        require_workspace_owner(&tx, workspace).await?;
        let rows = tx
            .query(
                "SELECT id,name,permissions,revision,disabled_at IS NOT NULL FROM workspace_roles
             WHERE workspace=$1 AND id>$2 ORDER BY id LIMIT 51",
                &[&workspace, &after],
            )
            .await?;
        let custom = rows
            .iter()
            .take(50)
            .map(|row| {
                Ok(WorkspaceRole {
                    id: row.try_get::<_, i64>(0)?.to_string(),
                    name: row.try_get(1)?,
                    permissions: row.try_get(2)?,
                    revision: Some(row.try_get(3)?),
                    disabled: row.try_get(4)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let predefined = Role::PREDEFINED
            .into_iter()
            .map(|role| WorkspaceRole {
                id: role.id().into(),
                name: role.title().into(),
                permissions: role
                    .permissions()
                    .iter()
                    .map(|permission| (*permission).to_owned())
                    .collect(),
                revision: None,
                disabled: false,
            })
            .collect();
        let next_cursor = if rows.len() > 50 {
            custom.last().map(|role| role.id.clone())
        } else {
            None
        };
        Ok(RoleCatalog {
            predefined,
            custom,
            available_permissions: WORKSPACE_PERMISSIONS,
            next_cursor,
        })
    }

    pub(crate) async fn create_workspace_role(
        &self,
        account: &AccountActor,
        workspace: i64,
        role: RoleDefinition,
        request_id: &str,
    ) -> Result<WorkspaceRole> {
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
        let result = tx
            .query_one(
                "SELECT public.create_workspace_role($1,$2,$3,$4,$5)",
                &[&workspace, &id, &role.name, &role.permissions, &request_id],
            )
            .await?
            .try_get(0)?;
        let revision = effective_revision(result)?;
        tx.commit().await?;
        tracing::info!(
            workspace,
            role = id,
            actor,
            request_id,
            "workspace role created"
        );
        Ok(WorkspaceRole {
            id: id.to_string(),
            name: role.name,
            permissions: role.permissions,
            revision: Some(revision),
            disabled: false,
        })
    }

    pub(crate) async fn change_workspace_role(
        &self,
        account: &AccountActor,
        workspace: i64,
        id: i64,
        expected: i32,
        role: Option<RoleDefinition>,
        request_id: &str,
    ) -> Result<i32> {
        if expected < 1 {
            return Err(Error::invalid("expectedRevision"));
        }
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let name = role.as_ref().map(|role| role.name.as_str());
        let permissions = role.as_ref().map(|role| role.permissions.as_slice());
        let result = tx
            .query_one(
                "SELECT public.change_workspace_role($1,$2,$3,$4,$5,$6)",
                &[&workspace, &id, &expected, &name, &permissions, &request_id],
            )
            .await?
            .try_get(0)?;
        let revision = effective_revision(result)?;
        tx.commit().await?;
        tracing::info!(
            workspace,
            role = id,
            actor,
            request_id,
            revision,
            disabled = role.is_none(),
            "workspace role changed"
        );
        Ok(revision)
    }

    pub(crate) async fn change_workspace_member_role(
        &self,
        account: &AccountActor,
        workspace: i64,
        member: i64,
        role: RoleAssignment,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let result = tx
            .query_one(
                "SELECT public.change_workspace_member_role($1,$2,$3,$4,$5,$6)",
                &[
                    &workspace,
                    &member,
                    &role.predefined,
                    &role.custom,
                    &role.revision,
                    &request_id,
                ],
            )
            .await?
            .try_get(0)?;
        effective_revision(result)?;
        tx.commit().await?;
        tracing::info!(
            workspace,
            member,
            actor,
            request_id,
            "workspace member role changed"
        );
        Ok(())
    }
}

fn effective_revision(result: Option<i32>) -> Result<i32> {
    match result {
        None => Err(FailureCode::NotFound.into()),
        Some(0) => Err(FailureCode::StaleGeneration.into()),
        Some(-1) => Err(FailureCode::IdempotencyConflict.into()),
        Some(-2) => Err(last_owner_error()),
        Some(revision) => Ok(revision),
    }
}
