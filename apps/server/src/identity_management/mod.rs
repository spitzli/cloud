use std::{collections::BTreeSet, sync::Arc};

use provider::identity::{Error, MAX_JSON_BYTES, Provider};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use wire::{
    identity::{ChangeSettingRequest, SettingKey, SettingSnapshot},
    provider_common::RequestContext,
};

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub locale: Option<String>,
    pub variant: Option<String>,
}

type StaffAdapter = dyn Fn(&str, &str) -> anyhow::Result<IdentityManagement> + Send + Sync;

#[derive(Clone)]
pub struct IdentityManagement {
    pub(crate) delegated: Option<Arc<StaffAdapter>>,
    provider: Arc<dyn Provider>,
    provider_key: String,
    subjects: BTreeSet<String>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct SettingsSnapshot {
    pub revision: String,
    pub settings: Map<String, Value>,
    pub inherited: bool,
    pub can_reset: bool,
    fields: Vec<Value>,
    label: String,
}

pub(crate) fn valid_revision(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn decode(snapshot: SettingSnapshot) -> Result<SettingsSnapshot, Error> {
    if snapshot.json.len() > MAX_JSON_BYTES {
        return Err(Error::Unavailable);
    }
    let body: SettingsSnapshot =
        serde_json::from_slice(&snapshot.json).map_err(|_| Error::Unavailable)?;
    if !valid_revision(&body.revision) {
        return Err(Error::Unavailable);
    }
    Ok(body)
}

impl IdentityManagement {
    pub fn new(
        provider: Arc<dyn Provider>,
        provider_key: String,
        subjects: BTreeSet<String>,
    ) -> anyhow::Result<Self> {
        anyhow::ensure!(
            !subjects.is_empty()
                && subjects
                    .iter()
                    .all(|subject| (1..=256).contains(&subject.len())
                        && !subject.chars().any(char::is_control)),
            "identity management requires an explicit staff subject allowlist"
        );
        Ok(Self {
            delegated: None,
            provider,
            provider_key,
            subjects,
        })
    }

    pub fn bind_staff(
        &mut self,
        adapter: impl Fn(&str, &str) -> anyhow::Result<Self> + Send + Sync + 'static,
    ) {
        self.delegated = Some(Arc::new(adapter));
    }

    pub(crate) fn permits(&self, subject: &str) -> bool {
        self.subjects.contains(subject)
    }

    pub(crate) fn provider_key(&self) -> &str {
        &self.provider_key
    }

    pub(crate) async fn catalog(&self) -> Result<Value, Error> {
        let data = self.provider.catalog().await?.json;
        if data.len() > MAX_JSON_BYTES {
            return Err(Error::Unavailable);
        }
        let object: Map<String, Value> =
            serde_json::from_slice(&data).map_err(|_| Error::Unavailable)?;
        Ok(Value::Object(object))
    }

    pub(crate) async fn read(&self, setting: &SettingKey) -> Result<SettingsSnapshot, Error> {
        decode(self.provider.read_setting(setting.clone()).await?)
    }

    pub(crate) async fn change(
        &self,
        setting: SettingKey,
        request_id: &str,
        revision: &str,
        patch: Option<&Map<String, Value>>,
    ) -> Result<SettingsSnapshot, Error> {
        let patch_json = patch
            .map(serde_json::to_vec)
            .transpose()
            .map_err(|_| Error::Invalid)?
            .unwrap_or_default();
        if patch_json.len() > MAX_JSON_BYTES {
            return Err(Error::Invalid);
        }
        let snapshot = self
            .provider
            .change_setting(ChangeSettingRequest {
                key: Some(setting),
                context: Some(RequestContext {
                    request_id: request_id.into(),
                }),
                expected_revision: revision.into(),
                patch_json,
                reset: patch.is_none(),
            })
            .await?;
        decode(snapshot).map_err(|_| Error::Uncertain)
    }
}
