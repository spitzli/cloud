use crate::domain::Project;
use crate::domain::Result;
use crate::identity::AccountActor;
use crate::pagination::PageRequest;
use serde::Serialize;
use wire::cloud as w;

#[derive(Clone, Copy)]
pub struct ExchangeTarget {
    pub workspace: i64,
    pub provider: i64,
    pub binding: i64,
}

pub struct VerifiedWorkload<'a> {
    pub audience: &'a str,
    pub repository_owner: &'a str,
    pub repository: &'a str,
    pub subject: &'a str,
    pub expiry: i64,
    pub assertion_hash: [u8; 32],
    pub assertion_id_hash: [u8; 32],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGrant {
    pub project: String,
    pub scope: &'static str,
    pub active: bool,
}

#[derive(Clone, Copy)]
pub enum WorkloadCredential<'a> {
    Federated(&'a [u8; 32]),
    Impersonated(&'a [u8; 32]),
}

#[async_trait::async_trait]
pub trait WorkloadExchangeStore: Send + Sync {
    async fn grant_workload_project(
        &self,
        account: &AccountActor,
        workspace: i64,
        binding: i64,
        project: Project,
        request_id: &str,
    ) -> Result<ProjectGrant>;
    async fn revoke_workload_project(
        &self,
        account: &AccountActor,
        workspace: i64,
        binding: i64,
        request_id: &str,
    ) -> Result<()>;
    async fn workload_exchange_audience(&self, target: ExchangeTarget) -> Result<String>;
    async fn issue_workload_token(
        &self,
        target: ExchangeTarget,
        proof: VerifiedWorkload<'_>,
        token_hash: &[u8; 32],
        request_id: &str,
    ) -> Result<(i64, u64)>;
    async fn workload_apps(
        &self,
        credential: WorkloadCredential<'_>,
        project: Project,
        page: PageRequest,
        request_id: &str,
    ) -> Result<w::AppPage>;
}
