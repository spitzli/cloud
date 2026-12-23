//! Offerings and dedicated instances (ADR 0009). Implementations derive the
//! organization from the verified session and never from request bodies.
use crate::domain::{Result, offering::GeneratedKind};
use crate::identity::{AccountActor, IdentityBinding};
use crate::pagination::PageRequest;
use crate::workspaces::AccountPage;
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Clone, Copy)]
pub struct DeleteGrace {
    pub default_seconds: i32,
    pub min_seconds: i32,
    pub max_seconds: i32,
}

impl DeleteGrace {
    pub fn effective(self, revision: Option<i32>) -> i32 {
        revision
            .unwrap_or(self.default_seconds)
            .clamp(self.min_seconds, self.max_seconds)
    }
}

/// AES-256-GCM output of the instance secret keyring.
pub struct Sealed {
    pub key_id: String,
    pub nonce: Vec<u8>,
    pub ciphertext: Vec<u8>,
}

/// Instance secret keyring. Callers pass the AAD from `offering::secret_aad`.
pub trait SecretSealer: Send + Sync {
    fn seal(&self, aad: &str, plaintext: &[u8]) -> anyhow::Result<Sealed>;
    fn open(&self, aad: &str, sealed: &Sealed) -> anyhow::Result<Vec<u8>>;
    fn generate(&self, kind: GeneratedKind) -> anyhow::Result<String>;
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    pub id: String,
    pub organization: String,
    pub project: String,
    pub offering: String,
    pub offering_name: String,
    pub revision: i32,
    pub slug: String,
    pub state: String,
    pub desired_generation: i64,
    pub observed_generation: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<String>,
    pub address: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delete_after: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delete_grace_seconds: Option<i32>,
    pub created_at: i64,
}

/// What a mutation returns. Callers that may read re-fetch the detail.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceReceipt {
    pub id: String,
    pub state: String,
    pub desired_generation: i64,
}

#[derive(Serialize)]
pub struct InstanceDetail {
    #[serde(flatten)]
    pub instance: Instance,
    /// Customer view of the specification (no runner, plan or templates).
    pub spec: Value,
    pub values: Value,
    /// Status only: field, origin, revision and whether it was revealed.
    pub secrets: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretEvent {
    pub id: String,
    pub field: String,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    pub operator: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub revision: i64,
    pub request_id: String,
    pub at: i64,
}

/// One entry of an instance's database viewer trail (ADR 0010).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewerEvent {
    pub id: String,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    pub operator: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub staff_subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub request_id: String,
    pub at: i64,
}

/// An admitted database viewer session (ADR 0010).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewerSession {
    pub instance: String,
    /// Upstream user name: `principal:<id>` or
    /// `staff:<first 16 hex digits of SHA-256(issuer)>:<subject>`.
    pub user: String,
    pub operator: bool,
    /// Unix seconds; the session never outlives it.
    pub expires_at: i64,
}

/// Outcome of an operator viewer grant or ticket.
#[derive(Debug, PartialEq, Eq)]
pub enum OperatorViewer {
    Granted(i64),
    Issued,
    Unknown,
    /// The instance offers no viewer (SaaS mode, tool missing, not running).
    Disabled,
    /// The customer organization has not allowed operator access.
    NotApproved,
    /// No open grant of the calling staff member.
    NoGrant,
    /// The customer organization revoked this staff member's access.
    Blocked,
}

pub struct NewInstance<'a> {
    pub project: i64,
    pub offering: &'a str,
    /// The offering revision the caller saw; a newer active revision is a conflict.
    pub revision: i32,
    pub slug: &'a str,
    pub values: &'a Map<String, Value>,
}

pub enum InstanceChange<'a> {
    Values {
        expected: i64,
        values: &'a Map<String, Value>,
    },
    Regenerate {
        expected: i64,
        field: &'a str,
    },
}

#[async_trait::async_trait]
pub trait InstanceStore: Send + Sync {
    async fn instances(
        &self,
        actor: &AccountActor,
        org: i64,
        page: PageRequest,
        grace: DeleteGrace,
    ) -> Result<AccountPage<Instance>>;
    async fn instance(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        grace: DeleteGrace,
    ) -> Result<InstanceDetail>;
    async fn create_instance(
        &self,
        actor: &AccountActor,
        org: i64,
        input: NewInstance<'_>,
        sealer: &dyn SecretSealer,
        request_id: &str,
    ) -> Result<InstanceReceipt>;
    async fn change_instance(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        change: InstanceChange<'_>,
        sealer: &dyn SecretSealer,
        request_id: &str,
    ) -> Result<InstanceReceipt>;
    /// Returns the plaintext once the field policy and audit event committed.
    /// Runs on the separate reveal database role; `Unavailable` without it.
    async fn reveal_instance_secret(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        field: &str,
        sealer: &dyn SecretSealer,
        request_id: &str,
    ) -> Result<String>;
    /// Apply current installation limits when scheduling the deletion.
    async fn delete_instance(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        confirm_slug: &str,
        grace: DeleteGrace,
        request_id: &str,
    ) -> Result<InstanceReceipt>;
    async fn cancel_instance_delete(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        request_id: &str,
    ) -> Result<InstanceReceipt>;
    async fn instance_secret_events(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        page: PageRequest,
    ) -> Result<AccountPage<SecretEvent>>;
    /// Active catalog offerings with the customer view of their specification.
    async fn catalog_offerings(&self, actor: &AccountActor, org: i64) -> Result<Value>;
    /// Viewer status, operator access, open grants and blocks.
    async fn instance_viewer(&self, actor: &AccountActor, org: i64, id: i64) -> Result<Value>;
    /// The complete viewer trail, oldest first, 50 per page.
    async fn instance_viewer_events(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        page: PageRequest,
    ) -> Result<AccountPage<ViewerEvent>>;
    /// Store a 60-second ticket (its SHA-256) for the caller's own grant at
    /// `origin`, creating the grant on first use; needs `instances.viewer.open`.
    async fn instance_viewer_ticket(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        ticket: &[u8; 32],
        origin: &str,
        request_id: &str,
    ) -> Result<()>;
    /// Organization owners and admins allow or withdraw operator access.
    async fn set_instance_viewer_operator_access(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        allowed: bool,
        request_id: &str,
    ) -> Result<()>;
    async fn revoke_instance_viewer_grant(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        grant: i64,
        request_id: &str,
    ) -> Result<()>;
    /// Owners and admins lift the block a revocation left for a member or staff identity.
    async fn lift_instance_viewer_block(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        grant: i64,
        request_id: &str,
    ) -> Result<()>;
    /// Viewer plugin: redeem a ticket once at its origin and open a session.
    async fn redeem_viewer_ticket(
        &self,
        ticket: &[u8; 32],
        origin: &str,
        session: &[u8; 32],
        request_id: &str,
    ) -> Result<Option<ViewerSession>>;
    /// Viewer plugin: re-admit a session; `None` once revoked or expired.
    async fn admit_viewer_session(
        &self,
        session: &[u8; 32],
        origin: &str,
    ) -> Result<Option<ViewerSession>>;
    async fn end_viewer_session(&self, session: &[u8; 32]) -> Result<()>;
}

pub struct NewOffering<'a> {
    pub slug: &'a str,
    pub name: &'a str,
    pub visibility: &'a str,
    pub saas_mode: bool,
}

pub enum ResumeDelete {
    Resumed,
    NotPaused,
    Missing,
    PermissionDenied,
}

pub enum OperatorReveal {
    Value(String),
    Denied,
    Deleting,
    Missing,
}

pub struct OfferingEdit<'a> {
    pub expected_version: i32,
    pub name: Option<&'a str>,
    pub visibility: Option<&'a str>,
    pub saas_mode: Option<bool>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum EditOutcome {
    Updated(i32),
    Unknown,
    Stale,
    PlanActive,
    PlanMissing,
    PlanMismatch,
    KeyringMissing,
    SaasViewer,
}

/// Outcome of activating an offering revision.
#[derive(Debug, PartialEq, Eq)]
pub enum Activation {
    Activated,
    Unknown,
    /// A SaaS-mode revision must pin the active SaaS plan.
    PlanMismatch,
    /// A SaaS-mode offering needs the instance keyring to generate values.
    KeyringMissing,
    /// A SaaS-mode revision includes the database viewer (ADR 0010).
    SaasViewer,
}

/// Operator break-glass reveal under the dedicated reveal database role. The
/// audit event commits only after the ciphertext opened.
#[async_trait::async_trait]
pub trait OperatorSecretReveal: Send + Sync {
    async fn reveal_instance_secret(
        &self,
        instance: i64,
        field: &str,
        reason: &str,
        staff: IdentityBinding<'_>,
        sealer: &dyn SecretSealer,
        request_id: &str,
    ) -> anyhow::Result<OperatorReveal>;
}

/// Installation operator side; runs under the configuration database role.
#[async_trait::async_trait]
pub trait OfferingStore: Send + Sync {
    async fn offerings(&self) -> anyhow::Result<Value>;
    /// `None` when the slug is taken or another offering already uses SaaS mode.
    async fn create_offering(
        &self,
        offering: &NewOffering<'_>,
        staff: IdentityBinding<'_>,
        request_id: &str,
    ) -> anyhow::Result<Option<i64>>;
    async fn edit_offering(
        &self,
        offering: i64,
        edit: &OfferingEdit<'_>,
        staff: IdentityBinding<'_>,
        keyring: bool,
        request_id: &str,
    ) -> anyhow::Result<EditOutcome>;
    /// `Ok(None)` for an unknown offering, `Ok(Some(-1))` for an unknown plan,
    /// `Ok(Some(-2))` when an ID changes kind, secrecy or type.
    async fn add_offering_revision(
        &self,
        offering: i64,
        spec: &Value,
        staff: IdentityBinding<'_>,
        request_id: &str,
    ) -> anyhow::Result<Option<i32>>;
    /// `keyring`: whether this process has the instance secret keyring.
    async fn activate_offering_revision(
        &self,
        offering: i64,
        revision: i32,
        staff: IdentityBinding<'_>,
        keyring: bool,
        request_id: &str,
    ) -> anyhow::Result<Activation>;
    /// Up to 51 instances across organizations after `after`, by ID.
    async fn operator_instances(
        &self,
        state: Option<&str>,
        offering: Option<&str>,
        organization: Option<i64>,
        after: i64,
    ) -> anyhow::Result<Value>;
    /// Non-secret values, secret status and events; `None` when unknown.
    async fn operator_instance(&self, instance: i64) -> anyhow::Result<Option<Value>>;
    async fn resume_instance_delete(
        &self,
        instance: i64,
        staff: IdentityBinding<'_>,
        request_id: &str,
    ) -> anyhow::Result<ResumeDelete>;
    /// Viewer status, open grants and the event trail; `None` when unknown.
    async fn operator_instance_viewer(&self, instance: i64) -> anyhow::Result<Option<Value>>;
    /// Revoke open operator grants of staff outside the allowlist (offboarding).
    async fn operator_revoke_unlisted_viewer_grants(
        &self,
        issuer: &str,
        subjects: &[String],
        request_id: &str,
    ) -> anyhow::Result<i32>;
    /// Grant the staff member viewer access for 8 hours with a reason (customer-visible).
    async fn operator_grant_instance_viewer(
        &self,
        instance: i64,
        reason: &str,
        staff: IdentityBinding<'_>,
        request_id: &str,
        fresh_mfa: bool,
    ) -> anyhow::Result<OperatorViewer>;
    /// Revoke the staff member's own grant; whether one was open.
    async fn operator_revoke_instance_viewer(
        &self,
        instance: i64,
        staff: IdentityBinding<'_>,
        request_id: &str,
    ) -> anyhow::Result<bool>;
    /// Store a 60-second ticket (its SHA-256) for the staff member's grant.
    async fn operator_instance_viewer_ticket(
        &self,
        instance: i64,
        ticket: &[u8; 32],
        origin: &str,
        staff: IdentityBinding<'_>,
        request_id: &str,
    ) -> anyhow::Result<OperatorViewer>;
}
