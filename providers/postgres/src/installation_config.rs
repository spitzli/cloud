pub(super) use spitzli_storage::installation_config::*;
use std::{collections::BTreeSet, sync::Arc};

use deadpool_postgres::Pool;
use serde_json::{Map, Value};
use tokio_postgres::GenericClient;

use super::{migrations, open_pool};
use crate::identity::IdentityBinding;
use spitzli_file_storage::config::FileStorageConfig;

#[derive(Clone)]
pub struct InstallationConfig {
    pub(super) ids: super::snowflake::Ids,
    pub(super) pool: Pool,
    storage_hosts: Arc<BTreeSet<String>>,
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
            ids: super::snowflake::Ids::new(dsn)?,
            storage_hosts: Arc::new(storage_hosts),
        })
    }

    async fn change(
        &self,
        revision: Option<i64>,
        seed: Option<SaasSeed>,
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
        if let Some(seed) = seed {
            let saved: Option<Value> = tx
                .query_one(
                    "SELECT public.change_saas_control(NULL,'file',$1,$2,$3,$4)",
                    &[&seed.pin, &seed.spec, &seed.bundle, &request],
                )
                .await
                .map_err(anyhow::Error::from)?
                .try_get(0)
                .map_err(anyhow::Error::from)?;
            saved.ok_or_else(|| SaveError::Conflict("saas".into()))?;
        }
        if proposed == current.settings && imported == current.last_import {
            tx.commit().await.map_err(anyhow::Error::from)?;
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

pub(super) async fn bind_staff(
    db: &impl GenericClient,
    staff: Option<IdentityBinding<'_>>,
) -> anyhow::Result<()> {
    let (issuer, subject) = staff
        .as_ref()
        .map(|actor| (actor.issuer(), actor.subject()))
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

#[async_trait::async_trait]
impl SettingsStore for InstallationConfig {
    async fn plugin_control(&self) -> anyhow::Result<Value> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one("SELECT public.read_plugin_control()", &[])
            .await?
            .try_get(0)?)
    }
    async fn control_receipt(
        &self,
        id: &str,
        op: &str,
        staff: IdentityBinding<'_>,
    ) -> anyhow::Result<Option<Value>> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        bind_staff(&*tx, Some(staff)).await?;
        let receipt = tx
            .query_one("SELECT public.plugin_control_receipt($1,$2)", &[&id, &op])
            .await?
            .try_get(0)?;
        tx.commit().await?;
        Ok(receipt)
    }
    async fn apply_control(
        &self,
        w: PluginControlWrite<'_>,
        staff: IdentityBinding<'_>,
    ) -> anyhow::Result<String> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        bind_staff(&*tx, Some(staff)).await?;
        let result = tx
            .query_one(
                "SELECT public.apply_plugin_control($1,$2,$3,$4,$5,$6,$7)",
                &[
                    &w.epoch,
                    &w.id,
                    &w.operation,
                    &w.fingerprint,
                    &w.request,
                    &w.method,
                    &w.replacement,
                ],
            )
            .await?
            .try_get(0)?;
        tx.commit().await?;
        Ok(result)
    }
    async fn read_operator_iam(&self) -> anyhow::Result<Option<Value>> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one("SELECT public.read_operator_iam()", &[])
            .await?
            .try_get(0)?)
    }

    async fn change_operator_iam(&self, v: &OperatorIamChange<'_>) -> anyhow::Result<bool> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.change_operator_iam($1,$2,$3,$4,$5,$6,$7,$8,$9)",
                &[
                    &v.installation,
                    &v.issuer,
                    v.home,
                    &v.expected,
                    v.document,
                    &v.viewers,
                    &v.actor,
                    &v.action,
                    &v.request_id,
                ],
            )
            .await?
            .try_get(0)?)
    }

    async fn billing_policy(&self) -> anyhow::Result<Value> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one("SELECT public.read_billing_policy()", &[])
            .await?
            .try_get(0)?)
    }

    async fn persist_billing_decision(
        &self,
        policy_revision: i64,
        billing_revision: i64,
        subscription: &str,
        decision: &Value,
    ) -> anyhow::Result<bool> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.persist_billing_decision($1,$2,$3,$4)",
                &[&policy_revision, &billing_revision, &subscription, decision],
            )
            .await?
            .try_get(0)?)
    }

    async fn change_billing_policy(
        &self,
        expected: i64,
        policy: &Value,
        request: &str,
        staff: IdentityBinding<'_>,
    ) -> Result<Value, SaveError> {
        let mut db = self.pool.get().await.map_err(anyhow::Error::from)?;
        let tx = db.transaction().await.map_err(anyhow::Error::from)?;
        bind_staff(&*tx, Some(staff)).await?;
        let value: Option<Value> = tx
            .query_one(
                "SELECT public.change_billing_policy($1,$2,$3)",
                &[&expected, policy, &request],
            )
            .await
            .map_err(anyhow::Error::from)?
            .try_get(0)
            .map_err(anyhow::Error::from)?;
        let saved = value.ok_or(SaveError::Stale)?;
        tx.commit().await.map_err(anyhow::Error::from)?;
        Ok(saved)
    }

    async fn saas_control(&self) -> anyhow::Result<Value> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one("SELECT public.read_saas_control()", &[])
            .await?
            .try_get(0)?)
    }

    async fn change_saas(
        &self,
        expected: Option<i64>,
        operation: &str,
        pin: Option<&str>,
        plan: Option<(&Value, Option<&[u8]>)>,
        request: &str,
        staff: Option<IdentityBinding<'_>>,
    ) -> Result<Value, SaveError> {
        let mut db = self.pool.get().await.map_err(anyhow::Error::from)?;
        let tx = db.transaction().await.map_err(anyhow::Error::from)?;
        bind_staff(&*tx, staff).await?;
        let (spec, bundle) = plan.unzip();
        let bundle = bundle.flatten();
        let result: Option<Value> = tx
            .query_one(
                "SELECT public.change_saas_control($1,$2,$3,$4,$5,$6)",
                &[&expected, &operation, &pin, &spec, &bundle, &request],
            )
            .await
            .map_err(|error| {
                // The SaaS offering pins another plan (migration 0062).
                if crate::in_use(&error) {
                    SaveError::Conflict("plan".into())
                } else {
                    anyhow::Error::from(error).into()
                }
            })?
            .try_get(0)
            .map_err(anyhow::Error::from)?;
        let document = result.ok_or(SaveError::Stale)?;
        tx.commit().await.map_err(anyhow::Error::from)?;
        tracing::info!(
            request_id = request,
            operation,
            pin,
            "SaaS configuration saved"
        );
        Ok(document)
    }

    async fn snapshot(&self) -> anyhow::Result<Snapshot> {
        read(&**self.pool.get().await?).await
    }

    async fn begin_identity_change(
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
                    &staff.issuer(),
                    &staff.subject(),
                    &revision,
                    intent,
                ],
            )
            .await?
            .try_get(0)?)
    }

    async fn finish_identity_change(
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

    async fn plugin(
        &self,
        action: &str,
        digest: &str,
        instance: &str,
    ) -> anyhow::Result<Option<PluginSnapshot>> {
        plugin_snapshot(&**self.pool.get().await?, action, digest, instance).await
    }

    async fn update_plugin(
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

    async fn replace(
        &self,
        revision: i64,
        document: Value,
        request: &str,
        staff: Option<IdentityBinding<'_>>,
    ) -> Result<Snapshot, SaveError> {
        self.change(Some(revision), None, document, request, staff)
            .await
    }

    async fn import(
        &self,
        fields: Value,
        saas: Option<SaasSeed>,
        request: &str,
    ) -> Result<Snapshot, SaveError> {
        self.change(None, saas, fields, request, None).await
    }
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
