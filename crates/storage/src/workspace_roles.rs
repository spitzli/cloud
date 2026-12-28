use crate::domain::Error;
use crate::domain::Result;
use crate::identity::AccountActor;
use crate::pagination::PageRequest;
use iam::{workspace_permissions, workspace_role_id};
use serde::Serialize;

pub struct RoleAssignment {
    pub predefined: Option<&'static str>,
    pub custom: Option<i64>,
    pub revision: Option<i32>,
}

impl RoleAssignment {
    pub fn parse(role: &str, revision: Option<i32>) -> Result<Self> {
        if let Some(role) = workspace_role_id(role) {
            if revision.is_some() {
                return Err(Error::invalid("roleRevision"));
            }
            return Ok(Self {
                predefined: Some(role),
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

pub struct RoleDefinition {
    pub name: String,
    pub permissions: Vec<String>,
}

impl RoleDefinition {
    pub fn parse(name: String, mut permissions: Vec<String>) -> Result<Self> {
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
            || count > workspace_permissions().count()
            || permissions
                .iter()
                .any(|permission| !workspace_permissions().any(|id| id == permission))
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
pub struct WorkspaceRole {
    pub id: String,
    pub name: String,
    pub permissions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<i32>,
    pub disabled: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleCatalog {
    pub predefined: Vec<WorkspaceRole>,
    pub custom: Vec<WorkspaceRole>,
    pub available_permissions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[async_trait::async_trait]
pub trait WorkspaceRoleStore: Send + Sync {
    async fn list_workspace_roles(
        &self,
        account: &AccountActor,
        workspace: i64,
        page: PageRequest,
    ) -> Result<RoleCatalog>;
    async fn create_workspace_role(
        &self,
        account: &AccountActor,
        workspace: i64,
        role: RoleDefinition,
        request_id: &str,
    ) -> Result<WorkspaceRole>;
    async fn change_workspace_role(
        &self,
        account: &AccountActor,
        workspace: i64,
        id: i64,
        expected: i32,
        role: Option<RoleDefinition>,
        request_id: &str,
    ) -> Result<i32>;
    async fn change_workspace_member_role(
        &self,
        account: &AccountActor,
        workspace: i64,
        member: i64,
        role: RoleAssignment,
        request_id: &str,
    ) -> Result<()>;
}
