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

#[derive(Serialize)]
pub struct InstanceDetail {
    #[serde(flatten)]
    pub instance: Instance,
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
    ) -> Result<InstanceDetail>;
    async fn change_instance(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        change: InstanceChange<'_>,
        sealer: &dyn SecretSealer,
        request_id: &str,
    ) -> Result<InstanceDetail>;
    /// Returns the plaintext once the field policy and audit event committed.
    async fn reveal_instance_secret(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        field: &str,
        sealer: &dyn SecretSealer,
        request_id: &str,
    ) -> Result<String>;
    async fn delete_instance(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        confirm_slug: &str,
        request_id: &str,
    ) -> Result<InstanceDetail>;
    async fn instance_secret_events(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        after: i64,
    ) -> Result<AccountPage<SecretEvent>>;
    /// Active catalog offerings without deploy plan and derived templates.
    async fn catalog_offerings(&self, actor: &AccountActor, org: i64) -> Result<Value>;
}

pub struct NewOffering<'a> {
    pub slug: &'a str,
    pub name: &'a str,
    pub visibility: &'a str,
    pub saas_mode: bool,
}

pub enum OperatorReveal {
    Sealed { sealed: Sealed, revision: i64 },
    Denied,
    Missing,
}

/// Installation operator side; runs under the configuration database role.
#[async_trait::async_trait]
pub trait OfferingStore: Send + Sync {
    async fn offerings(&self) -> anyhow::Result<Value>;
    /// `None` when the slug is taken or another offering already uses SaaS mode.
    async fn create_offering(
        &self,
        offering: &NewOffering<'_>,
        staff: Option<IdentityBinding<'_>>,
        request_id: &str,
    ) -> anyhow::Result<Option<i64>>;
    /// `Ok(None)` for an unknown offering, `Ok(Some(-1))` for an unknown plan.
    async fn add_offering_revision(
        &self,
        offering: i64,
        spec: &Value,
        staff: Option<IdentityBinding<'_>>,
        request_id: &str,
    ) -> anyhow::Result<Option<i32>>;
    async fn activate_offering_revision(
        &self,
        offering: i64,
        revision: i32,
        staff: Option<IdentityBinding<'_>>,
        request_id: &str,
    ) -> anyhow::Result<bool>;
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
    async fn reveal_instance_secret(
        &self,
        instance: i64,
        field: &str,
        reason: &str,
        staff: IdentityBinding<'_>,
        request_id: &str,
    ) -> anyhow::Result<OperatorReveal>;
}
