use crate::identity::IdentityBinding;
use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
pub struct OrganizationBinding {
    #[serde(skip)]
    pub revision: i64,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_instance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issuer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_name: Option<String>,
}

pub enum BindingIntent<'a> {
    Link(&'a str),
    Provision,
    Reconcile,
}

pub struct OrganizationArchive<'a> {
    pub organization: i64,
    pub request_id: &'a str,
    pub actor: &'a IdentityBinding<'a>,
    pub instance: &'a str,
    pub issuer: &'a str,
    pub expected_external_id: Option<&'a str>,
}

pub struct BindingWrite<'a> {
    pub organization: i64,
    pub revision: i64,
    pub instance: &'a str,
    pub issuer: &'a str,
    pub request_id: &'a str,
    pub actor: &'a IdentityBinding<'a>,
    pub allowed_ids: Option<&'a [String]>,
    pub allow_provisioning: bool,
}

pub enum PendingOrganization {
    Link { external_id: String },
    Provision { key: String, name: String },
}

#[derive(Debug)]
pub enum BindingDecision<T> {
    Accepted(T),
    Missing,
    Stale,
    Conflict,
    Denied,
}

pub enum BindingResult<'a> {
    Applied { external_id: &'a str, name: &'a str },
    Rejected,
    Unknown,
}

#[async_trait::async_trait]
pub trait IdentityOrganizationStore: Send + Sync {
    async fn identity_organization_binding(
        &self,
        organization: i64,
    ) -> anyhow::Result<Option<OrganizationBinding>>;
    async fn begin_identity_organization_binding(
        &self,
        write: &BindingWrite<'_>,
        intent: BindingIntent<'_>,
        new_key: &str,
    ) -> anyhow::Result<BindingDecision<PendingOrganization>>;
    async fn finish_identity_organization_binding(
        &self,
        organization: i64,
        request_id: &str,
        result: BindingResult<'_>,
    ) -> anyhow::Result<BindingDecision<()>>;
    async fn detach_identity_organization_binding(
        &self,
        write: &BindingWrite<'_>,
    ) -> anyhow::Result<BindingDecision<()>>;
    /// Archives an organization created by onboarding and retires all access it owns.
    /// Returns the detached provider organization ID. `Conflict` means an unfinished
    /// or foreign link, `Stale` a mismatched expected provider organization.
    async fn archive_onboarded_organization(
        &self,
        archive: &OrganizationArchive<'_>,
    ) -> anyhow::Result<BindingDecision<Option<String>>>;
}
