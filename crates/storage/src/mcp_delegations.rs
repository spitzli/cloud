use crate::domain::Result;
use crate::identity::AccountActor;
use crate::identity::Actor;
use crate::pagination::PageRequest;
use serde::Serialize;

pub const READ: &str = "apps.read";

pub const MAX_PROJECTS: usize = 32;

#[derive(Serialize)]
pub struct DelegationProject {
    pub id: String,
    pub name: Option<String>,
    pub icon: String,
    pub personal: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationProjectPage {
    pub items: Vec<DelegationProject>,
    pub next_cursor: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delegation {
    pub id: String,
    pub client_id: String,
    pub project_ids: Vec<String>,
    pub expires_at: i64,
    pub revoked: bool,
    pub active: bool,
}

#[async_trait::async_trait]
pub trait DelegationStore: Send + Sync {
    async fn delegation_projects(&self, actor: &Actor, after: i64)
    -> Result<DelegationProjectPage>;
    async fn register_delegation(
        &self,
        actor: &Actor,
        client: &str,
        auth_request: &str,
        code_hash: &[u8],
        projects: &[i64],
        request_id: &str,
    ) -> Result<()>;
    async fn activate_delegation(
        &self,
        actor: Actor,
        client: &str,
        code_hash: &[u8],
        request_id: &str,
    ) -> Result<i64>;
    async fn account_delegations(
        &self,
        actor: &AccountActor,
        page: PageRequest,
    ) -> Result<crate::workspaces::AccountPage<Delegation>>;
    async fn revoke_delegation(
        &self,
        actor: &AccountActor,
        id: i64,
        request_id: &str,
    ) -> Result<()>;
}
