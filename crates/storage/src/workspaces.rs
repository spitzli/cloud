use crate::domain::Result;
use crate::identity::AccountActor;
use serde::Serialize;

pub const PAGE_LIMIT: usize = 50;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalWorkspace {
    pub workspace: String,
    pub project: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub personal: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub organization_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProject {
    pub id: String,
    pub name: Option<String>,
    pub icon: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountPage<T> {
    pub items: Vec<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

impl<T> AccountPage<T> {
    pub fn new(mut items: Vec<T>, id: impl FnOnce(&T) -> &String) -> Self {
        let next_cursor = if items.len() > PAGE_LIMIT {
            items.truncate(PAGE_LIMIT);
            items.last().map(id).cloned()
        } else {
            None
        };
        Self { items, next_cursor }
    }
}

#[async_trait::async_trait]
pub trait WorkspaceStore: Send + Sync {
    async fn ensure_personal_workspace(
        &self,
        account: &AccountActor,
        request_id: &str,
    ) -> Result<PersonalWorkspace>;
    async fn list_account_workspaces(
        &self,
        account: &AccountActor,
        after: i64,
    ) -> Result<AccountPage<Workspace>>;
    async fn account_workspace(&self, account: &AccountActor, id: i64) -> Result<Workspace>;
    async fn list_workspace_projects(
        &self,
        account: &AccountActor,
        workspace: i64,
        after: i64,
    ) -> Result<AccountPage<WorkspaceProject>>;
    async fn create_workspace_project(
        &self,
        account: &AccountActor,
        workspace: i64,
        name: &str,
        request_id: &str,
    ) -> Result<WorkspaceProject>;
}
