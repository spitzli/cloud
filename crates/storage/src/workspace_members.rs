use crate::domain::Result;
use crate::identity::AccountActor;
use crate::pagination::PageRequest;
use crate::workspace_roles::RoleAssignment;
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invitation {
    pub id: String,
    pub token: String,
    pub expires_at: i64,
}

#[derive(Serialize)]
pub struct Member {
    pub principal: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    pub role: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberPage {
    pub items: Vec<Member>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Serialize)]
pub struct JoinedWorkspace {
    pub workspace: String,
    pub principal: String,
    pub role: String,
}

#[async_trait::async_trait]
pub trait WorkspaceMemberStore: Send + Sync {
    async fn invite_workspace_member(
        &self,
        account: &AccountActor,
        workspace: i64,
        email: &str,
        role: RoleAssignment,
        request_id: &str,
    ) -> Result<Invitation>;
    async fn accept_workspace_invitation(
        &self,
        account: &AccountActor,
        token: &str,
        request_id: &str,
    ) -> Result<JoinedWorkspace>;
    async fn list_workspace_members(
        &self,
        account: &AccountActor,
        workspace: i64,
        page: PageRequest,
    ) -> Result<MemberPage>;
    async fn revoke_workspace_member(
        &self,
        account: &AccountActor,
        workspace: i64,
        principal: i64,
        request_id: &str,
    ) -> Result<()>;
}
