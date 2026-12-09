use std::{collections::BTreeSet, sync::Arc};

use deadpool_postgres::Pool;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio_postgres::GenericClient;

use super::{migrations, open_pool};
use crate::{identity::IdentityBinding, storage::file_config::FileStorageConfig};

pub const SECTIONS: &[&str] = &["file_storage", "worker_concurrency"];

#[derive(Clone, Debug, Serialize)]
pub struct Snapshot {
    pub revision: i64,
    pub settings: Value,
    #[serde(skip)]
    last_import: Value,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct ManagedSettings {
    pub(crate) file_storage: Option<FileStorageConfig>,
    worker_concurrency: Option<usize>,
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

#[derive(Clone)]
pub struct InstallationConfig {
    pool: Pool,
    storage_hosts: Arc<BTreeSet<String>>,
}

#[derive(Serialize)]
pub(crate) struct PluginSnapshot {
    pub(crate) revision: i64,
    pub(crate) configuration: Value,
}

pub(crate) async fn plugin_snapshot(
    db: &impl GenericClient,
    action: &str,
    digest: &str,
    instance: &str,
) -> anyhow::Result<Option<PluginSnapshot>> {
    let row = db
        .query_opt(
            "SELECT revision,configuration FROM public.read_extension_configuration($1,$2,$3)",
            &[&action, &digest, &instance],
        )
        .await?;
    row.map(|row| {
        Ok(PluginSnapshot {
            revision: row.try_get("revision")?,
            configuration: row.try_get("configuration")?,
        })
    })
    .transpose()
}

pub(crate) async fn lock(tx: &impl GenericClient) -> anyhow::Result<()> {
    tx.query_one("SELECT pg_advisory_xact_lock(3940505266)", &[])
        .await?;
    Ok(())
}

pub(crate) async fn read(db: &impl GenericClient) -> anyhow::Result<Snapshot> {
    let row = db
        .query_opt(
            "SELECT revision,settings,last_import FROM installation_config WHERE singleton",
            &[],
        )
        .await?;
    match row {
        Some(row) => Ok(Snapshot {
            revision: row.try_get("revision")?,
            settings: row.try_get("settings")?,
            last_import: row.try_get("last_import")?,
        }),
        None => Ok(Snapshot {
            revision: 0,
            settings: Value::Object(Map::new()),
            last_import: Value::Object(Map::new()),
        }),
    }
}

impl ManagedSettings {
    fn validate(value: &Value) -> Result<Self, SaveError> {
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
    pub(crate) fn typed(&self) -> Result<ManagedSettings, SaveError> {
        ManagedSettings::validate(&self.settings)
    }
}

impl InstallationConfig {
    pub async fn open(dsn: &str, allowed_storage_hosts: &str) -> anyhow::Result<Self> {
        let pool = open_pool(dsn)?;
        let db = pool.get().await?;
        migrations::verify(&**db).await?;
        drop(db);
        let storage_hosts = allowed_storage_hosts
            .split(',')
            .map(str::trim)
            .filter(|host| !host.is_empty())
            .map(str::to_ascii_lowercase)
            .collect();
        Ok(Self {
            pool,
            storage_hosts: Arc::new(storage_hosts),
        })
    }

    pub async fn snapshot(&self) -> anyhow::Result<Snapshot> {
        read(&**self.pool.get().await?).await
    }

    pub(crate) async fn begin_identity_change(
        &self,
        request_id: &str,
        (provider, scope, setting): (&str, &str, &str),
        revision: &str,
        intent: &Value,
        staff: &IdentityBinding<'_>,
    ) -> anyhow::Result<bool> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.begin_identity_settings_change($1,$2,$3,$4,$5,$6,$7,$8)",
                &[
                    &request_id,
                    &provider,
                    &scope,
                    &setting,
                    &staff.issuer,
                    &staff.subject,
                    &revision,
                    intent,
                ],
            )
            .await?
            .try_get(0)?)
    }

    pub(crate) async fn finish_identity_change(
        &self,
        request_id: &str,
        outcome: &str,
        revision: Option<&str>,
    ) -> anyhow::Result<bool> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.finish_identity_settings_change($1,$2,$3)",
                &[&request_id, &outcome, &revision],
            )
            .await?
            .try_get(0)?)
    }

    pub(crate) async fn plugin(
        &self,
        action: &str,
        digest: &str,
        instance: &str,
    ) -> anyhow::Result<Option<PluginSnapshot>> {
        plugin_snapshot(&**self.pool.get().await?, action, digest, instance).await
    }

    pub(crate) async fn update_plugin(
        &self,
        key: (&str, &str, &str),
        expected: i64,
        configuration: Value,
        request_id: &str,
        staff: Option<IdentityBinding<'_>>,
    ) -> Result<PluginSnapshot, SaveError> {
        let mut db = self.pool.get().await.map_err(anyhow::Error::from)?;
        let tx = db.transaction().await.map_err(anyhow::Error::from)?;
        bind_staff(&*tx, staff).await?;
        let revision: Option<i64> = tx
            .query_one(
                "SELECT public.save_extension_configuration($1,$2,$3,$4,$5,$6)",
                &[
                    &key.0,
                    &key.1,
                    &key.2,
                    &expected,
                    &configuration,
                    &request_id,
                ],
            )
            .await
            .map_err(anyhow::Error::from)?
            .try_get(0)
            .map_err(anyhow::Error::from)?;
        let revision = revision.ok_or(SaveError::Stale)?;
        tx.commit().await.map_err(anyhow::Error::from)?;
        tracing::info!(
            plugin = key.0,
            instance = key.2,
            revision,
            request_id,
            "plugin configuration saved"
        );
        Ok(PluginSnapshot {
            revision,
            configuration,
        })
    }

    pub async fn replace(
        &self,
        revision: i64,
        document: Value,
        request: &str,
        staff: Option<IdentityBinding<'_>>,
    ) -> Result<Snapshot, SaveError> {
        self.change(Some(revision), document, request, staff).await
    }

    pub async fn import(&self, fields: Value, request: &str) -> Result<Snapshot, SaveError> {
        self.change(None, fields, request, None).await
    }

    async fn change(
        &self,
        revision: Option<i64>,
        value: Value,
        request: &str,
        staff: Option<IdentityBinding<'_>>,
    ) -> Result<Snapshot, SaveError> {
        let mut db = self.pool.get().await.map_err(anyhow::Error::from)?;
        let tx = db.transaction().await.map_err(anyhow::Error::from)?;
        bind_staff(&*tx, staff).await?;
        lock(&*tx).await?;
        let current = read(&*tx).await?;
        let (proposed, imported, source) = if let Some(revision) = revision {
            if revision != current.revision {
                return Err(SaveError::Stale);
            }
            (value, current.last_import.clone(), "api")
        } else {
            let patch = object(&value)?;
            let proposed = merge(&current.last_import, patch, &current.settings, "")?;
            let imported = merge(&current.last_import, patch, &current.last_import, "")?;
            (proposed, imported, "file")
        };
        let typed = ManagedSettings::validate(&proposed)?;
        if let Some(storage) = &typed.file_storage {
            storage
                .validate_hosts(&self.storage_hosts)
                .map_err(|_| SaveError::Invalid)?;
        }
        validate_bound_destinations(
            &*tx,
            current.typed()?.file_storage.as_ref(),
            typed.file_storage.as_ref(),
        )
        .await?;
        if proposed == current.settings && imported == current.last_import {
            return Ok(current);
        }
        let sections: Vec<_> = SECTIONS
            .iter()
            .copied()
            .filter(|section| current.settings.get(*section) != proposed.get(*section))
            .collect();
        let next: Option<i64> = tx
            .query_one(
                "SELECT public.save_installation_config($1,$2,$3,$4,$5,$6)",
                &[
                    &current.revision,
                    &proposed,
                    &imported,
                    &source,
                    &request,
                    &sections,
                ],
            )
            .await
            .map_err(anyhow::Error::from)?
            .try_get(0)
            .map_err(anyhow::Error::from)?;
        let revision = next.ok_or(SaveError::Stale)?;
        tx.commit().await.map_err(anyhow::Error::from)?;
        tracing::info!(
            revision,
            request_id = request,
            source,
            ?sections,
            "installation configuration saved"
        );
        Ok(Snapshot {
            revision,
            settings: proposed,
            last_import: imported,
        })
    }
}

async fn bind_staff(
    db: &impl GenericClient,
    staff: Option<IdentityBinding<'_>>,
) -> anyhow::Result<()> {
    let (issuer, subject) = staff
        .map(|actor| (actor.issuer, actor.subject))
        .unwrap_or_default();
    db.query_one(
        "SELECT set_config('cloud.config_staff_issuer',$1,true),set_config('cloud.config_staff_subject',$2,true)",
        &[&issuer,&subject],
    ).await?;
    Ok(())
}

fn object(value: &Value) -> Result<&Map<String, Value>, SaveError> {
    value.as_object().ok_or(SaveError::Invalid)
}

fn merge(
    base: &Value,
    incoming: &Map<String, Value>,
    current: &Value,
    path: &str,
) -> Result<Value, SaveError> {
    let mut result = object(current)?.clone();
    for (key, value) in incoming {
        let prior = base.get(key).filter(|item| !item.is_null());
        let existing = current.get(key).filter(|item| !item.is_null());
        let next = (!value.is_null()).then_some(value);
        let location = if path.is_empty() {
            key.clone()
        } else {
            format!("{path}.{key}")
        };
        if next == prior {
            continue;
        }
        if let Some(fields) = value.as_object()
            && prior.is_none_or(Value::is_object)
            && existing.is_none_or(Value::is_object)
        {
            let empty = Value::Object(Map::new());
            result.insert(
                key.clone(),
                merge(
                    prior.unwrap_or(&empty),
                    fields,
                    existing.unwrap_or(&empty),
                    &location,
                )?,
            );
        } else if existing == prior || existing == next {
            if let Some(value) = next {
                result.insert(key.clone(), value.clone());
            } else {
                result.remove(key);
            }
        } else {
            return Err(SaveError::Conflict(location));
        }
    }
    Ok(Value::Object(result))
}

async fn validate_bound_destinations(
    db: &impl GenericClient,
    old: Option<&FileStorageConfig>,
    new: Option<&FileStorageConfig>,
) -> Result<(), SaveError> {
    let placements = db.query(
        "SELECT backend,backend_instance,assigned_root,credential_ref FROM public.bound_file_destinations()",
        &[],
    ).await.map_err(anyhow::Error::from)?;
    for row in placements {
        let new = new.ok_or(SaveError::BoundPlacement)?;
        let backend: &str = row.try_get("backend").map_err(anyhow::Error::from)?;
        let instance: &str = row
            .try_get("backend_instance")
            .map_err(anyhow::Error::from)?;
        let root: &str = row.try_get("assigned_root").map_err(anyhow::Error::from)?;
        let reference: &str = row.try_get("credential_ref").map_err(anyhow::Error::from)?;
        if new.placement_kind(instance, root, reference).ok() != Some(backend)
            || old.is_some_and(|old| {
                old.pinned_destination(instance, reference).ok()
                    != new.pinned_destination(instance, reference).ok()
            })
        {
            return Err(SaveError::BoundPlacement);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn file_edits_merge_with_disjoint_api_changes_and_reject_conflicts() {
        let before = json!({"file_storage": {"first":"a", "second":"b"}, "worker_concurrency":1});
        let current =
            json!({"file_storage": {"first":"api", "second":"b"}, "worker_concurrency":2});
        let seed = json!({"file_storage":{"first":"a", "second":"file"}});
        let result = merge(&before, object(&seed).unwrap(), &current, "").unwrap();
        assert_eq!(
            result,
            json!({"file_storage":{"first":"api","second":"file"},"worker_concurrency":2})
        );
        let conflict = json!({"file_storage":{"first":"file"}});
        assert!(
            matches!(merge(&before,object(&conflict).unwrap(),&current,""),
            Err(SaveError::Conflict(path)) if path=="file_storage.first")
        );
        let remove = json!({"file_storage":{"second":null}});
        let removed = merge(&before, object(&remove).unwrap(), &current, "").unwrap();
        assert_eq!(
            removed,
            json!({"file_storage":{"first":"api"},"worker_concurrency":2})
        );
    }
}
