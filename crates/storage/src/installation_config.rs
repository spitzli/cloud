use crate::identity::IdentityBinding;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use spitzli_file_storage::config::FileStorageConfig;

pub const SECTIONS: &[&str] = &["file_storage", "worker_concurrency", "plugin_events"];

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
    pub file_storage: Option<FileStorageConfig>,
    pub worker_concurrency: Option<usize>,
    #[serde(rename = "plugin_events")]
    pub _plugin_events: Option<bool>,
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

#[async_trait::async_trait]
pub trait SettingsStore: Send + Sync {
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
    async fn import(&self, fields: Value, request: &str) -> Result<Snapshot, SaveError>;
}
