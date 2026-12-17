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

/// An operator invitation of a customer company through the identity plugin.
pub struct CustomerInvite<'a> {
    pub key: &'a str,
    pub name: &'a str,
    pub slug: &'a str,
    pub email: &'a str,
    pub given_name: &'a str,
    pub family_name: &'a str,
    pub instance: &'a str,
    pub issuer: &'a str,
    pub request_id: &'a str,
    pub actor: &'a IdentityBinding<'a>,
}

/// `status` is `pending` (call the provider), a recorded state (replay), `slug` or `conflict`.
pub struct CustomerInviteRecord {
    pub status: String,
    pub id: Option<i64>,
    pub external_id: Option<String>,
    pub subject: Option<String>,
}

/// The stored inputs of a customer invitation (contact data erased once revoked or expired).
pub struct StoredInvitation {
    pub key: String,
    pub name: String,
    pub slug: String,
    pub email: Option<String>,
    pub given_name: Option<String>,
    pub family_name: Option<String>,
    pub state: String,
}

pub struct AccountAudit<'a> {
    pub request_id: &'a str,
    pub instance: &'a str,
    pub issuer: &'a str,
    pub actor: &'a IdentityBinding<'a>,
    /// `invite` or `remove`.
    pub operation: &'static str,
    pub key: &'a str,
    /// `requested`, `applied` or `failed`.
    pub outcome: &'static str,
    pub external_id: Option<&'a str>,
}

#[async_trait::async_trait]
pub trait IdentityOrganizationStore: Send + Sync {
    async fn begin_customer_invitation(
        &self,
        invite: &CustomerInvite<'_>,
    ) -> anyhow::Result<CustomerInviteRecord>;
    /// Returns the recorded state, `conflict` or `missing`.
    async fn finish_customer_invitation(
        &self,
        invite: &CustomerInvite<'_>,
        external_id: &str,
        subject: &str,
    ) -> anyhow::Result<String>;
    /// `{items, next}`: 50 invitations, newest first, older than `before`.
    async fn customer_invitations(&self, before: Option<i64>) -> anyhow::Result<serde_json::Value>;
    async fn customer_invitation(&self, id: i64) -> anyhow::Result<Option<StoredInvitation>>;
    /// Returns `missing`, `joined` (refused) or `revoked` with the invitation key.
    async fn revoke_customer_invitation(
        &self,
        id: i64,
        request_id: &str,
        actor: &IdentityBinding<'_>,
    ) -> anyhow::Result<(String, Option<String>)>;
    async fn customer_invitation_removed(
        &self,
        id: i64,
        external_id: &str,
        request_id: &str,
        actor: &IdentityBinding<'_>,
    ) -> anyhow::Result<()>;
    /// Audit of the raw account invitation and removal routes.
    async fn audit_identity_account(&self, audit: &AccountAudit<'_>) -> anyhow::Result<()>;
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
