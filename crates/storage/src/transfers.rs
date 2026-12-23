use crate::domain::Result;
use crate::identity::AccountActor;
use crate::pagination::PageRequest;
use crate::workspaces::AccountPage;
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transfer {
    pub id: String,
    pub kind: String,
    pub resource_id: String,
    pub destination_kind: String,
    pub destination_id: String,
    pub proposed_by: String,
    pub status: String,
    pub expires_at: i64,
    pub can_accept: bool,
    pub can_cancel: bool,
}

#[derive(Serialize)]
pub struct TransferPage {
    pub principal: String,
    #[serde(flatten)]
    pub page: AccountPage<Transfer>,
}

pub enum TransferSource {
    Workspace(i64),
    Project(i64),
}

pub enum TransferDestination {
    Account(i64),
    Organization(i64),
    Workspace(i64),
}

#[async_trait::async_trait]
pub trait TransferStore: Send + Sync {
    async fn list_transfers(&self, actor: &AccountActor, page: PageRequest)
    -> Result<TransferPage>;
    async fn propose_transfer(
        &self,
        actor: &AccountActor,
        source: TransferSource,
        destination: TransferDestination,
        request_id: &str,
    ) -> Result<Transfer>;
    async fn finish_transfer(
        &self,
        actor: &AccountActor,
        id: i64,
        accept: bool,
        request_id: &str,
    ) -> Result<()>;
}
