use crate::domain::Error;
use crate::domain::Result;
use crate::identity::AccountActor;
use serde::Serialize;

pub const GITHUB_ISSUER: &str = "https://token.actions.githubusercontent.com";

#[derive(Clone, Copy)]
pub enum ResourceKind {
    ServiceAccount,
    Provider,
    Binding,
}

impl ResourceKind {
    pub fn database(self) -> &'static str {
        match self {
            Self::ServiceAccount => "service-account",
            Self::Provider => "provider",
            Self::Binding => "binding",
        }
    }
}

pub enum CreateWorkloadIdentity {
    ServiceAccount(String),
    Provider(String),
    Binding(BindingInput),
}

impl CreateWorkloadIdentity {
    pub fn service_account(name: String) -> Result<Self> {
        Ok(Self::ServiceAccount(workload_name(name)?))
    }

    pub fn provider(name: String) -> Result<Self> {
        Ok(Self::Provider(workload_name(name)?))
    }

    pub fn kind(&self) -> ResourceKind {
        match self {
            Self::ServiceAccount(_) => ResourceKind::ServiceAccount,
            Self::Provider(_) => ResourceKind::Provider,
            Self::Binding(_) => ResourceKind::Binding,
        }
    }
}

pub fn workload_name(name: String) -> Result<String> {
    let name = name.trim();
    if !(1..=80).contains(&name.chars().count()) || name.chars().any(char::is_control) {
        return Err(Error::invalid("name"));
    }
    Ok(name.to_owned())
}

pub struct BindingInput {
    pub service_account: i64,
    pub provider: i64,
    pub repository_owner_id: String,
    pub repository_id: String,
    pub subject: String,
}

impl BindingInput {
    pub fn parse(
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

pub fn github_id(value: &str) -> bool {
    !value.starts_with('0')
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && value.parse::<u64>().is_ok()
}

#[derive(Serialize)]
pub struct WorkloadServiceAccount {
    pub id: String,
    pub name: String,
    pub active: bool,
}

#[derive(Serialize)]
pub struct WorkloadProvider {
    pub id: String,
    pub name: String,
    pub kind: &'static str,
    pub issuer: &'static str,
    pub audience: String,
    pub active: bool,
}

impl WorkloadProvider {
    pub fn github(id: i64, name: String, audience: String) -> Self {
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
pub struct WorkloadBinding {
    pub id: String,
    pub service_account: String,
    pub provider: String,
    pub repository_owner_id: String,
    pub repository_id: String,
    pub subject: String,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant_active: Option<bool>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum WorkloadIdentity {
    ServiceAccount(WorkloadServiceAccount),
    Provider(WorkloadProvider),
    Binding(WorkloadBinding),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkloadIdentityCatalog {
    pub exchange_enabled: bool,
    pub service_accounts: Vec<WorkloadServiceAccount>,
    pub providers: Vec<WorkloadProvider>,
    pub bindings: Vec<WorkloadBinding>,
}

#[async_trait::async_trait]
pub trait WorkloadIdentityStore: Send + Sync {
    async fn list_workload_identity(
        &self,
        account: &AccountActor,
        workspace: i64,
        exchange_enabled: bool,
    ) -> Result<WorkloadIdentityCatalog>;
    async fn create_workload_identity(
        &self,
        account: &AccountActor,
        workspace: i64,
        input: CreateWorkloadIdentity,
        request_id: &str,
    ) -> Result<WorkloadIdentity>;
    async fn disable_workload_identity(
        &self,
        account: &AccountActor,
        workspace: i64,
        id: i64,
        kind: ResourceKind,
        request_id: &str,
    ) -> Result<()>;
}
