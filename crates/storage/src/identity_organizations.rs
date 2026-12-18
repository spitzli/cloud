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
    /// The link came from a customer invitation; the identity plugin manages
    /// its provider organization and refuses to provision it again.
    Managed,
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

/// A revoke or cleanup request: missing, joined (refused) or the invitation state.
pub struct RevokedInvitation {
    pub status: String,
    pub cleanup: bool,
    pub blocker: Option<String>,
}

/// Provider inputs from a committed removal claim.
pub struct CleanupLease {
    pub expires_at: std::time::Instant,
    pub expected_external: String,
    pub key: String,
    pub confirmed: bool,
}

pub enum AccountAuditResult {
    Recorded,
    Blocked(String),
    Claimed(CleanupLease),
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
    pub allow_verified_accounts: bool,
    pub result_code: Option<&'a str>,
    pub external_id: Option<&'a str>,
}

#[async_trait::async_trait]
pub trait IdentityOrganizationStore: Send + Sync {
    async fn begin_customer_invitation(
        &self,
        invite: &CustomerInvite<'_>,
    ) -> anyhow::Result<CustomerInviteRecord>;
    /// Records the provider outcome: `Ok((organization, subject))` or a fixed
    /// failure code. Returns the recorded state, `failed`, `uncertain`,
    /// `conflict`, `missing`, `revoked` (closed meanwhile: remove the
    /// provider organization) or `closed` (closed meanwhile, removal blocked
    /// by a link of another live organization).
    async fn finish_customer_invitation(
        &self,
        invite: &CustomerInvite<'_>,
        outcome: Result<(&str, &str), &str>,
    ) -> anyhow::Result<String>;
    /// Expires unjoined invitations past their date; returns how many.
    async fn expire_customer_invitations(&self, request_id: &str) -> anyhow::Result<i64>;
    /// `{items, next}`: 50 invitations, newest first, older than `before`.
    async fn customer_invitations(
        &self,
        before: Option<i64>,
        request_id: &str,
    ) -> anyhow::Result<serde_json::Value>;
    async fn customer_invitation(&self, id: i64) -> anyhow::Result<Option<StoredInvitation>>;
    async fn revoke_customer_invitation(
        &self,
        id: i64,
        request_id: &str,
        actor: &IdentityBinding<'_>,
        instance: &str,
        issuer: &str,
        deliberate: bool,
    ) -> anyhow::Result<RevokedInvitation>;
    async fn reconcile_customer_invitation(
        &self,
        id: i64,
        request_id: &str,
        actor: &IdentityBinding<'_>,
        instance: &str,
        issuer: &str,
    ) -> anyhow::Result<bool>;
    /// Revalidate and commit a lease fenced by (id, random request_id).
    /// None means no provider call is authorized.
    async fn claim_customer_cleanup(
        &self,
        id: i64,
        request_id: &str,
        instance: &str,
        issuer: &str,
        actor: Option<&IdentityBinding<'_>>,
    ) -> anyhow::Result<Option<CleanupLease>>;
    /// Records one provider removal: the organization and whether the plugin
    /// removed it, or a failure code (`verified_account` holds the cleanup). `actor` is `None` for the cleanup sweep.
    /// Returns whether the cleanup is still pending.
    async fn customer_invitation_removed(
        &self,
        id: i64,
        outcome: Result<(&str, bool), &str>,
        request_id: &str,
        actor: Option<&IdentityBinding<'_>>,
        instance: &str,
        issuer: &str,
    ) -> anyhow::Result<bool>;
    /// Candidates only, longest waiting first. Claim each before removal.
    async fn customer_invitation_cleanups(
        &self,
        instance: &str,
        issuer: &str,
    ) -> anyhow::Result<Vec<i64>>;
    /// Audit of the raw account invitation and removal routes.
    async fn audit_identity_account(
        &self,
        audit: &AccountAudit<'_>,
    ) -> anyhow::Result<AccountAuditResult>;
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
