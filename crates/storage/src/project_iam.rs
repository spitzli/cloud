use crate::domain::Result;
use crate::identity::AccountActor;
use crate::pagination::PageRequest;
use serde::Deserialize;
use serde::Serialize;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectRole {
    Reader,
    Deployer,
    Admin,
}

impl ProjectRole {
    pub fn id(self) -> &'static str {
        match self {
            Self::Reader => "reader",
            Self::Deployer => "deployer",
            Self::Admin => "admin",
        }
    }
}

#[derive(Serialize)]
pub struct ProjectMember {
    pub principal: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    pub role: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMemberPage {
    pub workspace: String,
    pub can_manage_admins: bool,
    pub items: Vec<ProjectMember>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[async_trait::async_trait]
pub trait ProjectIamStore: Send + Sync {
    async fn list_project_iam_members(
        &self,
        account: &AccountActor,
        project: i64,
        page: PageRequest,
    ) -> Result<ProjectMemberPage>;
    async fn change_project_iam_member(
        &self,
        account: &AccountActor,
        project: i64,
        target: i64,
        role: Option<ProjectRole>,
        request_id: &str,
    ) -> Result<()>;
}
