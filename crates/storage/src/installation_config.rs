use crate::identity::IdentityBinding;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use spitzli_file_storage::config::FileStorageConfig;

pub struct OperatorIamChange<'a> {
    pub installation: &'a str,
    pub issuer: &'a str,
    pub home: &'a Value,
    pub expected: i64,
    pub document: &'a Value,
    pub viewers: &'a [String],
    pub actor: &'a str,
    pub action: &'a str,
    pub request_id: &'a str,
}

pub const SECTIONS: &[&str] = &[
    "file_storage",
    "worker_concurrency",
    "plugin_events",
    "smtp",
];

#[derive(Clone, Debug, Serialize)]
pub struct Snapshot {
    pub revision: i64,
    pub settings: Value,
    #[serde(skip)]
    pub last_import: Value,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ManagedSettings {
    pub smtp: Option<SmtpProfile>,
    pub file_storage: Option<FileStorageConfig>,
    pub worker_concurrency: Option<usize>,
    #[serde(rename = "plugin_events")]
    pub _plugin_events: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SmtpProfile {
    pub host: String,
    pub port: u16,
    pub tls: SmtpTls,
    pub sender_address: String,
    pub sender_name: String,
    pub credential_ref: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SmtpTls {
    Starttls,
    Implicit,
    LocalPlain,
}

pub fn mail_reference(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

pub fn mailbox_address(value: &str) -> bool {
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    (1..=64).contains(&local.len())
        && value.len() <= 254
        && local
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'-'))
        && hostname(domain)
}

fn hostname(value: &str) -> bool {
    (1..=253).contains(&value.len())
        && value.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

impl SmtpProfile {
    pub fn valid(&self) -> bool {
        hostname(&self.host)
            && self.port > 0
            && mailbox_address(&self.sender_address)
            && (1..=100).contains(&self.sender_name.len())
            && !self.sender_name.chars().any(char::is_control)
            && self.credential_ref.as_deref().is_none_or(mail_reference)
            && (self.tls != SmtpTls::LocalPlain
                || (self.host == "127.0.0.1" && self.credential_ref.is_none()))
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SaveError {
    #[error("invalid configuration")]
    Invalid,
    #[error("configuration revision changed")]
    Stale,
    #[error("file and API edits conflict at {0}")]
    Conflict(String),
    #[error("configuration would change an existing file area placement")]
    BoundPlacement,
    #[error(transparent)]
    Storage(#[from] anyhow::Error),
}

#[derive(PartialEq, Serialize)]
pub struct PluginSnapshot {
    pub revision: i64,
    pub configuration: Value,
}

impl ManagedSettings {
    pub fn validate(value: &Value) -> Result<Self, SaveError> {
        let settings: Self =
            serde_json::from_value(value.clone()).map_err(|_| SaveError::Invalid)?;
        if settings
            .worker_concurrency
            .is_some_and(|count| !(1..=8).contains(&count))
        {
            return Err(SaveError::Invalid);
        }
        if settings.smtp.as_ref().is_some_and(|smtp| !smtp.valid()) {
            return Err(SaveError::Invalid);
        }
        if let Some(storage) = &settings.file_storage {
            storage
                .validate_for_database()
                .map_err(|_| SaveError::Invalid)?;
        }
        Ok(settings)
    }
}

impl Snapshot {
    pub fn typed(&self) -> Result<ManagedSettings, SaveError> {
        ManagedSettings::validate(&self.settings)
    }
}

pub struct SaasSeed {
    pub pin: String,
    pub spec: Value,
    pub bundle: Vec<u8>,
}

pub struct PluginControlWrite<'a> {
    pub epoch: i64,
    pub id: &'a str,
    pub operation: &'a str,
    pub fingerprint: &'a str,
    pub request: &'a str,
    pub method: &'a str,
    pub replacement: Option<&'a Value>,
}

#[async_trait::async_trait]
pub trait SettingsStore: Send + Sync {
    async fn plugin_control(&self) -> anyhow::Result<Value>;
    async fn control_receipt(
        &self,
        id: &str,
        operation: &str,
        staff: IdentityBinding<'_>,
    ) -> anyhow::Result<Option<Value>>;
    async fn apply_control(
        &self,
        write: PluginControlWrite<'_>,
        staff: IdentityBinding<'_>,
    ) -> anyhow::Result<String>;
    async fn read_operator_iam(&self) -> anyhow::Result<Option<Value>>;
    async fn change_operator_iam(&self, change: &OperatorIamChange<'_>) -> anyhow::Result<bool>;
    async fn billing_policy(&self) -> anyhow::Result<Value>;
    /// False means the policy or subscription evidence has been superseded.
    async fn persist_billing_decision(
        &self,
        policy_revision: i64,
        billing_revision: i64,
        subscription: &str,
        decision: &Value,
    ) -> anyhow::Result<bool>;
    async fn change_billing_policy(
        &self,
        expected: i64,
        policy: &Value,
        request: &str,
        staff: IdentityBinding<'_>,
    ) -> Result<Value, SaveError>;
    async fn saas_control(&self) -> anyhow::Result<Value>;
    async fn change_saas(
        &self,
        expected: Option<i64>,
        operation: &str,
        pin: Option<&str>,
        plan: Option<(&Value, Option<&[u8]>)>,
        request: &str,
        staff: Option<IdentityBinding<'_>>,
    ) -> Result<Value, SaveError>;
    async fn snapshot(&self) -> anyhow::Result<Snapshot>;
    async fn begin_identity_change(
        &self,
        request_id: &str,
        target: (&str, &str, &str),
        revision: &str,
        intent: &Value,
        staff: &IdentityBinding<'_>,
    ) -> anyhow::Result<bool>;
    async fn finish_identity_change(
        &self,
        request_id: &str,
        outcome: &str,
        revision: Option<&str>,
    ) -> anyhow::Result<bool>;
    async fn plugin(
        &self,
        action: &str,
        digest: &str,
        instance: &str,
    ) -> anyhow::Result<Option<PluginSnapshot>>;
    async fn update_plugin(
        &self,
        key: (&str, &str, &str),
        expected: i64,
        configuration: Value,
        request_id: &str,
        staff: Option<IdentityBinding<'_>>,
    ) -> Result<PluginSnapshot, SaveError>;
    async fn replace(
        &self,
        revision: i64,
        document: Value,
        request: &str,
        staff: Option<IdentityBinding<'_>>,
    ) -> Result<Snapshot, SaveError>;
    async fn import(
        &self,
        fields: Value,
        saas: Option<SaasSeed>,
        request: &str,
    ) -> Result<Snapshot, SaveError>;
}
