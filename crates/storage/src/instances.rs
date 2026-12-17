//! Offerings and dedicated instances (ADR 0009). Implementations derive the
//! organization from the verified session and never from request bodies.
use crate::domain::{Result, offering::GeneratedKind};
use crate::identity::{AccountActor, IdentityBinding};
use crate::workspaces::AccountPage;
use serde::Serialize;
use serde_json::{Map, Value};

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
        after: i64,
    ) -> Result<AccountPage<Instance>>;
    async fn instance(&self, actor: &AccountActor, org: i64, id: i64) -> Result<InstanceDetail>;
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
    /// The runner starts after `grace_seconds`; until then it can be cancelled.
    async fn delete_instance(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        confirm_slug: &str,
        grace_seconds: i32,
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
        after: i64,
    ) -> Result<AccountPage<SecretEvent>>;
    /// Active catalog offerings with the customer view of their specification.
    async fn catalog_offerings(&self, actor: &AccountActor, org: i64) -> Result<Value>;
}

pub struct NewOffering<'a> {
    pub slug: &'a str,
    pub name: &'a str,
    pub visibility: &'a str,
    pub saas_mode: bool,
}

pub enum OperatorReveal {
    Value(String),
    Denied,
    Deleting,
    Missing,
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
}
