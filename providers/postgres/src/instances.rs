use deadpool_postgres::{Pool, Transaction};
use serde_json::{Map, Value};
pub(super) use spitzli_storage::instances::*;
use spitzli_storage::pagination::PageRequest;
use tokio_postgres::Row;
use wire::cloud::FailureCode;

use super::{PostgresStore, installation_config::InstallationConfig};
use crate::{
    domain::{
        Error, Project, Result,
        offering::{OfferingSpec, instance_slug, secret_aad},
    },
    identity::{AccountActor, Actor, IdentityBinding},
    pool_error, sql_error,
    workspaces::AccountPage,
};

const READ: &str = "instances.read";
const VIEWER_OPEN: &str = "instances.viewer.open";
/// Account tokens carry only this scope; IAM decides the instance permission.
const ACCOUNT_ACTION: &str = "account.workspaces";
const COLUMNS: &str = "id,project,offering,revision,slug,state,desired_generation,observed_generation,
    progress,address,extract(epoch FROM delete_after)::bigint,extract(epoch FROM created_at)::bigint";

fn instance(row: &Row, org: i64, grace: DeleteGrace) -> Result<Instance> {
    let get = |index| row.try_get::<_, i64>(index).map_err(sql_error);
    let delete_after = row.try_get(10).map_err(sql_error)?;
    let seconds = row.try_get("delete_grace_seconds").map_err(sql_error)?;
    Ok(Instance {
        id: get(0)?.to_string(),
        organization: org.to_string(),
        project: get(1)?.to_string(),
        offering: row.try_get(2).map_err(sql_error)?,
        offering_name: row.try_get("offering_name").map_err(sql_error)?,
        revision: row.try_get(3).map_err(sql_error)?,
        slug: row.try_get(4).map_err(sql_error)?,
        state: row.try_get(5).map_err(sql_error)?,
        desired_generation: get(6)?,
        observed_generation: get(7)?,
        progress: row.try_get(8).map_err(sql_error)?,
        address: row.try_get(9).map_err(sql_error)?,
        delete_after,
        created_at: get(11)?,
        delete_grace_seconds: match delete_after {
            Some(_) => seconds,
            None => Some(grace.effective(seconds)),
        },
    })
}

fn conflict(field: &'static str) -> Error {
    Error {
        code: FailureCode::Busy,
        field: Some(field),
    }
}

fn sealing(_: anyhow::Error) -> Error {
    tracing::error!("instance secret keyring failed");
    FailureCode::Unavailable.into()
}

fn forbidden(field: &'static str) -> Error {
    Error {
        code: FailureCode::Forbidden,
        field: Some(field),
    }
}

/// Open the ciphertext a reveal function returned (status, key, nonce,
/// ciphertext, revision). The AAD is recomputed, so a row moved to another
/// instance, field or revision fails to open.
fn open_revealed(
    sealer: &dyn SecretSealer,
    instance: i64,
    field: &str,
    row: &Row,
) -> anyhow::Result<String> {
    let revision: i64 = row.try_get(4)?;
    let sealed = Sealed {
        key_id: row.try_get(1)?,
        nonce: row.try_get(2)?,
        ciphertext: row.try_get(3)?,
    };
    let plaintext = sealer.open(&secret_aad(instance, field, revision), &sealed)?;
    Ok(String::from_utf8(plaintext)?)
}

/// Typed, sealed entries for one write. Plaintext never leaves this function.
#[derive(Default)]
struct Entries {
    values: Map<String, Value>,
    fields: Vec<String>,
    key_ids: Vec<String>,
    nonces: Vec<Vec<u8>>,
    ciphertexts: Vec<Vec<u8>>,
    origins: Vec<&'static str>,
}

impl Entries {
    fn seal(
        &mut self,
        sealer: &dyn SecretSealer,
        instance: i64,
        revision: i64,
        field: &str,
        plaintext: &str,
        origin: &'static str,
    ) -> Result<()> {
        let sealed = sealer
            .seal(&secret_aad(instance, field, revision), plaintext.as_bytes())
            .map_err(sealing)?;
        self.fields.push(field.to_owned());
        self.key_ids.push(sealed.key_id);
        self.nonces.push(sealed.nonce);
        self.ciphertexts.push(sealed.ciphertext);
        self.origins.push(origin);
        Ok(())
    }

    fn submitted(
        spec: &OfferingSpec,
        values: &Map<String, Value>,
        sealer: &dyn SecretSealer,
        instance: i64,
        revision: i64,
    ) -> Result<Self> {
        let mut entries = Self::default();
        for (id, value) in values {
            let field = spec
                .field(id)
                .filter(|field| field.accepts(value))
                .ok_or_else(|| Error::invalid("values"))?;
            match value {
                Value::String(secret) if field.secret => {
                    entries.seal(sealer, instance, revision, id, secret, "set")?;
                }
                _ => {
                    entries.values.insert(id.clone(), value.clone());
                }
            }
        }
        Ok(entries)
    }

    fn generate(
        &mut self,
        spec: &OfferingSpec,
        sealer: &dyn SecretSealer,
        instance: i64,
        revision: i64,
        only: Option<&str>,
        origin: &'static str,
    ) -> Result<()> {
        for value in &spec.generated {
            if only.is_none_or(|id| id == value.id) {
                let plaintext = sealer.generate(value.kind).map_err(sealing)?;
                self.seal(sealer, instance, revision, &value.id, &plaintext, origin)?;
            }
        }
        Ok(())
    }
}

fn stored_spec(value: Value) -> Result<OfferingSpec> {
    serde_json::from_value(value).map_err(|_| {
        tracing::error!("stored offering specification is invalid");
        FailureCode::Unavailable.into()
    })
}

impl PostgresStore {
    /// Bind the verified account and authorize `action` on one project.
    async fn authorize_instance_project(
        &self,
        tx: &Transaction<'_>,
        actor: &AccountActor,
        project: i64,
        action: &str,
    ) -> Result<i64> {
        let project = Project(project);
        let principal = Self::bind_actor(tx, actor.actor(), ACCOUNT_ACTION, Some(&project))
            .await?
            .ok_or(FailureCode::Forbidden)?;
        self.authorize(tx, principal, &project, action).await?;
        Ok(principal)
    }

    /// Resolve the instance inside the caller's organization, then authorize
    /// its project. Returns the principal and the project.
    async fn instance_scope(
        &self,
        tx: &Transaction<'_>,
        actor: &AccountActor,
        org: i64,
        id: i64,
        action: &str,
    ) -> Result<(i64, i64)> {
        Self::bind_actor(tx, actor.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let project: Option<i64> = tx
            .query_one("SELECT public.instance_project($1,$2)", &[&id, &org])
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        let project = project.ok_or(FailureCode::NotFound)?;
        let principal = self
            .authorize_instance_project(tx, actor, project, action)
            .await?;
        Ok((principal, project))
    }

    async fn receipt(tx: &Transaction<'_>, id: i64) -> Result<InstanceReceipt> {
        let row = tx
            .query_opt(
                "SELECT state,generation FROM public.lock_instance($1)",
                &[&id],
            )
            .await
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        Ok(InstanceReceipt {
            id: id.to_string(),
            state: row.try_get(0).map_err(sql_error)?,
            desired_generation: row.try_get(1).map_err(sql_error)?,
        })
    }

    async fn read_instance(
        tx: &Transaction<'_>,
        org: i64,
        id: i64,
        grace: DeleteGrace,
    ) -> Result<InstanceDetail> {
        let row = tx
            .query_opt(
                &format!("SELECT {COLUMNS},spec,entries,secrets,delete_grace_seconds,offering_name FROM public.read_instance($1)"),
                &[&id],
            )
            .await
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        Ok(InstanceDetail {
            instance: instance(&row, org, grace)?,
            spec: row.try_get(12).map_err(sql_error)?,
            values: row.try_get(13).map_err(sql_error)?,
            secrets: row.try_get(14).map_err(sql_error)?,
        })
    }

    async fn locked_spec(tx: &Transaction<'_>, id: i64) -> Result<OfferingSpec> {
        let row = tx
            .query_opt("SELECT spec FROM public.lock_instance($1)", &[&id])
            .await
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        stored_spec(row.try_get(0).map_err(sql_error)?)
    }
}

#[async_trait::async_trait]
impl InstanceStore for PostgresStore {
    async fn instances(
        &self,
        actor: &AccountActor,
        org: i64,
        page: PageRequest,
        grace: DeleteGrace,
    ) -> Result<AccountPage<Instance>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, actor.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        tx.query_opt(
            "SELECT 1 FROM public.list_cloud_organizations($1,0)",
            &[&org],
        )
        .await
        .map_err(sql_error)?
        .ok_or(FailureCode::NotFound)?;
        let projects = tx
            .query("SELECT project FROM public.instance_projects($1)", &[&org])
            .await
            .map_err(sql_error)?;
        let mut visible = Vec::with_capacity(projects.len());
        for row in projects {
            let project: i64 = row.try_get(0).map_err(sql_error)?;
            // ponytail: one policy evaluation per project; batch if organizations grow large.
            match self
                .authorize_instance_project(&tx, actor, project, READ)
                .await
            {
                Ok(_) => visible.push(project),
                Err(error) if error.code == FailureCode::Forbidden => {}
                Err(error) => return Err(error),
            }
        }
        let rows = tx
            .query(
                &format!(
                    "SELECT {COLUMNS},delete_grace_seconds,offering_name FROM public.list_instances($1,$2,$3)"
                ),
                &[&org, &visible, &page.after],
            )
            .await
            .map_err(sql_error)?;
        let items = rows
            .iter()
            .map(|row| instance(row, org, grace))
            .collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(page, items, |item| &item.id))
    }

    async fn instance(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        grace: DeleteGrace,
    ) -> Result<InstanceDetail> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        self.instance_scope(&tx, actor, org, id, READ).await?;
        Self::read_instance(&tx, org, id, grace).await
    }

    async fn create_instance(
        &self,
        actor: &AccountActor,
        org: i64,
        input: NewInstance<'_>,
        sealer: &dyn SecretSealer,
        request_id: &str,
    ) -> Result<InstanceReceipt> {
        if !instance_slug(input.slug) {
            return Err(Error::invalid("slug"));
        }
        let id = self.ids.next().await?;
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = self
            .authorize_instance_project(&tx, actor, input.project, "instances.create")
            .await?;
        let offering = tx
            .query_opt(
                "SELECT id,revision,spec,public.instance_slug_reserved_prefix($2) FROM public.instance_offering($1)",
                &[&input.offering, &input.slug],
            )
            .await
            .map_err(sql_error)?
            .ok_or_else(|| Error::invalid("offering"))?;
        if offering.try_get::<_, bool>(3).map_err(sql_error)? {
            return Err(Error::invalid("reservedSlugPrefix"));
        }
        let offering_id: i64 = offering.try_get(0).map_err(sql_error)?;
        let revision: i32 = offering.try_get(1).map_err(sql_error)?;
        if revision != input.revision {
            return Err(Error {
                code: FailureCode::StaleGeneration,
                field: Some("revision"),
            });
        }
        let spec = stored_spec(offering.try_get(2).map_err(sql_error)?)?;
        let mut entries = Entries::submitted(&spec, input.values, sealer, id, 1)?;
        entries.generate(&spec, sealer, id, 1, None, "generate")?;
        let status: Option<i32> = tx
            .query_one(
                "SELECT public.create_instance($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
                &[
                    &id,
                    &org,
                    &offering_id,
                    &revision,
                    &input.slug,
                    &Value::Object(entries.values),
                    &entries.fields,
                    &entries.key_ids,
                    &entries.nonces,
                    &entries.ciphertexts,
                    &entries.origins,
                    &request_id,
                ],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        match status {
            Some(1) => {}
            Some(0) => return Err(conflict("slug")),
            Some(-2) => return Err(forbidden("values")),
            Some(-4) => {
                return Err(Error {
                    code: FailureCode::StaleGeneration,
                    field: Some("revision"),
                });
            }
            Some(-5) => return Err(forbidden("organizationRole")),
            _ => return Err(FailureCode::NotFound.into()),
        }
        let created = Self::receipt(&tx, id).await?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            instance = id,
            organization = org,
            project = input.project,
            offering = offering_id,
            revision,
            principal,
            request_id,
            "instance created"
        );
        Ok(created)
    }

    async fn change_instance(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        change: InstanceChange<'_>,
        sealer: &dyn SecretSealer,
        request_id: &str,
    ) -> Result<InstanceReceipt> {
        let (InstanceChange::Values { expected, .. } | InstanceChange::Regenerate { expected, .. }) =
            change;
        let next = expected
            .checked_add(1)
            .ok_or_else(|| Error::invalid("expectedGeneration"))?;
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let (principal, _) = self
            .instance_scope(&tx, actor, org, id, "instances.update")
            .await?;
        let spec = Self::locked_spec(&tx, id).await?;
        let (entries, action) = match change {
            InstanceChange::Values { values, .. } => (
                Entries::submitted(&spec, values, sealer, id, next)?,
                "values",
            ),
            InstanceChange::Regenerate { field, .. } => {
                spec.generated(field)
                    .ok_or_else(|| Error::invalid("field"))?;
                let mut entries = Entries::default();
                entries.generate(&spec, sealer, id, next, Some(field), "regenerate")?;
                (entries, "regenerate")
            }
        };
        let status: Option<i64> = tx
            .query_one(
                "SELECT public.change_instance($1,$2,$3,$4,$5,$6,$7,$8,$9)",
                &[
                    &id,
                    &expected,
                    &Value::Object(entries.values),
                    &entries.fields,
                    &entries.key_ids,
                    &entries.nonces,
                    &entries.ciphertexts,
                    &entries.origins,
                    &request_id,
                ],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        let generation = match status {
            Some(-1) => return Err(FailureCode::StaleGeneration.into()),
            Some(-2) => return Err(forbidden("values")),
            Some(-3) => return Err(conflict("state")),
            Some(generation) if generation > 0 => generation,
            _ => return Err(FailureCode::NotFound.into()),
        };
        let changed = Self::receipt(&tx, id).await?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            instance = id,
            organization = org,
            generation,
            principal,
            request_id,
            action,
            "instance changed"
        );
        Ok(changed)
    }

    async fn reveal_instance_secret(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        field: &str,
        sealer: &dyn SecretSealer,
        request_id: &str,
    ) -> Result<String> {
        let reveal = self.reveal.as_ref().ok_or_else(|| {
            tracing::warn!("instance secret reveal needs CLOUD_REVEAL_DSN");
            Error {
                code: FailureCode::Unavailable,
                field: Some("revealDatabase"),
            }
        })?;
        // The authorizing transaction stays open until the reveal committed: it
        // holds the project's IAM policy locks (iam_lock_project_policies), so
        // a policy change revoking instances.secrets.reveal waits for this
        // reveal or, if it committed first, fails the authorization here.
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let (principal, project) = self
            .instance_scope(&tx, actor, org, id, "instances.secrets.reveal")
            .await?;
        let plaintext = reveal
            .customer(
                actor.actor(),
                principal,
                project,
                id,
                field,
                sealer,
                request_id,
            )
            .await?;
        drop(tx);
        tracing::info!(
            instance = id,
            organization = org,
            field,
            principal,
            request_id,
            "instance secret revealed"
        );
        Ok(plaintext)
    }

    async fn delete_instance(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        confirm_slug: &str,
        grace: DeleteGrace,
        request_id: &str,
    ) -> Result<InstanceReceipt> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let (principal, _) = self
            .instance_scope(&tx, actor, org, id, "instances.delete")
            .await?;
        let status: Option<i32> = tx
            .query_one(
                "SELECT public.delete_instance($1,$2,$3,$4,$5,$6)",
                &[
                    &id,
                    &confirm_slug,
                    &request_id,
                    &grace.default_seconds,
                    &grace.min_seconds,
                    &grace.max_seconds,
                ],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        match status {
            Some(1) => {}
            Some(0) => return Err(Error::invalid("confirm")),
            Some(-3) => return Err(conflict("state")),
            Some(-5) => return Err(forbidden("organizationRole")),
            _ => return Err(FailureCode::NotFound.into()),
        }
        let row = tx
            .query_one(
                "SELECT state,desired_generation,delete_grace_seconds,offering_name FROM public.read_instance($1)",
                &[&id],
            )
            .await
            .map_err(sql_error)?;
        let deleting = InstanceReceipt {
            id: id.to_string(),
            state: row.try_get(0).map_err(sql_error)?,
            desired_generation: row.try_get(1).map_err(sql_error)?,
        };
        let grace_seconds: i32 = row.try_get(2).map_err(sql_error)?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            instance = id,
            organization = org,
            principal,
            request_id,
            grace_seconds,
            "instance deletion requested"
        );
        Ok(deleting)
    }

    async fn cancel_instance_delete(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        request_id: &str,
    ) -> Result<InstanceReceipt> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let (principal, _) = self
            .instance_scope(&tx, actor, org, id, "instances.delete")
            .await?;
        let status: Option<i64> = tx
            .query_one(
                "SELECT public.cancel_instance_delete($1,$2)",
                &[&id, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        match status {
            Some(-3) => return Err(conflict("state")),
            Some(-5) => return Err(forbidden("organizationRole")),
            Some(generation) if generation > 0 => {}
            _ => return Err(FailureCode::NotFound.into()),
        }
        let restored = Self::receipt(&tx, id).await?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            instance = id,
            organization = org,
            principal,
            request_id,
            "instance deletion cancelled"
        );
        Ok(restored)
    }

    async fn instance_secret_events(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        page: PageRequest,
    ) -> Result<AccountPage<SecretEvent>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        self.instance_scope(&tx, actor, org, id, READ).await?;
        let rows = tx
            .query(
                "SELECT id,field,action,actor,operator,reason,revision,request_id,
                    extract(epoch FROM at)::bigint FROM public.list_instance_secret_events($1,$2)",
                &[&id, &page.after],
            )
            .await
            .map_err(sql_error)?;
        let items = rows
            .iter()
            .map(|row| {
                Ok(SecretEvent {
                    id: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
                    field: row.try_get(1).map_err(sql_error)?,
                    action: row.try_get(2).map_err(sql_error)?,
                    actor: row
                        .try_get::<_, Option<i64>>(3)
                        .map_err(sql_error)?
                        .map(|id| id.to_string()),
                    operator: row.try_get(4).map_err(sql_error)?,
                    reason: row.try_get(5).map_err(sql_error)?,
                    revision: row.try_get(6).map_err(sql_error)?,
                    request_id: row.try_get(7).map_err(sql_error)?,
                    at: row.try_get(8).map_err(sql_error)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(page, items, |item| &item.id))
    }

    async fn catalog_offerings(&self, actor: &AccountActor, org: i64) -> Result<Value> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, actor.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        tx.query_opt(
            "SELECT 1 FROM public.list_cloud_organizations($1,0)",
            &[&org],
        )
        .await
        .map_err(sql_error)?
        .ok_or(FailureCode::NotFound)?;
        tx.query_one("SELECT public.list_catalog_offerings($1)", &[&org])
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)
    }

    async fn instance_viewer(&self, actor: &AccountActor, org: i64, id: i64) -> Result<Value> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        self.instance_scope(&tx, actor, org, id, READ).await?;
        let detail: Option<Value> = tx
            .query_one("SELECT public.read_instance_viewer($1)", &[&id])
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        detail.ok_or_else(|| FailureCode::NotFound.into())
    }

    async fn instance_viewer_events(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        page: PageRequest,
    ) -> Result<AccountPage<ViewerEvent>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        self.instance_scope(&tx, actor, org, id, READ).await?;
        let rows = tx
            .query(
                "SELECT id,action,grant_id,actor,operator,staff_subject,reason,request_id,
                    extract(epoch FROM at)::bigint FROM public.list_instance_viewer_events($1,$2)",
                &[&id, &page.after],
            )
            .await
            .map_err(sql_error)?;
        let text = |row: &Row, index| {
            row.try_get::<_, Option<i64>>(index)
                .map(|id| id.map(|id| id.to_string()))
                .map_err(sql_error)
        };
        let items = rows
            .iter()
            .map(|row| {
                Ok(ViewerEvent {
                    id: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
                    action: row.try_get(1).map_err(sql_error)?,
                    grant: text(row, 2)?,
                    actor: text(row, 3)?,
                    operator: row.try_get(4).map_err(sql_error)?,
                    staff_subject: row.try_get(5).map_err(sql_error)?,
                    reason: row.try_get(6).map_err(sql_error)?,
                    request_id: row.try_get(7).map_err(sql_error)?,
                    at: row.try_get(8).map_err(sql_error)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(page, items, |item| &item.id))
    }

    async fn lift_instance_viewer_block(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        grant: i64,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let (principal, _) = self.instance_scope(&tx, actor, org, id, READ).await?;
        let status: Option<i32> = tx
            .query_one(
                "SELECT public.lift_instance_viewer_block($1,$2,$3)",
                &[&id, &grant, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        match status {
            Some(1) => {}
            Some(-5) => return Err(forbidden("organizationRole")),
            _ => return Err(FailureCode::NotFound.into()),
        }
        tx.commit().await.map_err(sql_error)?;
        tracing::warn!(
            instance = id,
            organization = org,
            principal,
            grant,
            request_id,
            "instance viewer block lifted"
        );
        Ok(())
    }

    async fn instance_viewer_ticket(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        ticket: &[u8; 32],
        origin: &str,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let (principal, _) = self
            .instance_scope(&tx, actor, org, id, VIEWER_OPEN)
            .await?;
        let status: Option<i32> = tx
            .query_one(
                "SELECT public.customer_instance_viewer_ticket($1,$2,$3,$4)",
                &[&id, &ticket.as_slice(), &origin, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        match status {
            Some(1) => {}
            Some(-1) => return Err(conflict("viewer")),
            Some(-4) => return Err(forbidden("viewerBlocked")),
            _ => return Err(FailureCode::NotFound.into()),
        }
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            instance = id,
            organization = org,
            principal,
            request_id,
            "instance viewer ticket issued"
        );
        Ok(())
    }

    async fn set_instance_viewer_operator_access(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        allowed: bool,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let (principal, _) = self
            .instance_scope(&tx, actor, org, id, "instances.update")
            .await?;
        let status: Option<i32> = tx
            .query_one(
                "SELECT public.set_instance_viewer_operator_access($1,$2,$3)",
                &[&id, &allowed, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        match status {
            Some(1) => {}
            Some(-1) => return Err(conflict("viewer")),
            Some(-5) => return Err(forbidden("organizationRole")),
            _ => return Err(FailureCode::NotFound.into()),
        }
        tx.commit().await.map_err(sql_error)?;
        tracing::warn!(
            instance = id,
            organization = org,
            principal,
            allowed,
            request_id,
            "instance viewer operator access changed"
        );
        Ok(())
    }

    async fn revoke_instance_viewer_grant(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        grant: i64,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let (principal, _) = self.instance_scope(&tx, actor, org, id, READ).await?;
        let status: Option<i32> = tx
            .query_one(
                "SELECT public.revoke_instance_viewer_grant($1,$2,$3)",
                &[&id, &grant, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        match status {
            Some(1) => {}
            Some(-5) => return Err(forbidden("organizationRole")),
            _ => return Err(FailureCode::NotFound.into()),
        }
        tx.commit().await.map_err(sql_error)?;
        tracing::warn!(
            instance = id,
            organization = org,
            principal,
            grant,
            request_id,
            "instance viewer grant revoked"
        );
        Ok(())
    }

    async fn redeem_viewer_ticket(
        &self,
        ticket: &[u8; 32],
        origin: &str,
        session: &[u8; 32],
        request_id: &str,
    ) -> Result<Option<ViewerSession>> {
        let redeemed = self
            .redeem_viewer_ticket_once(ticket, origin, session, request_id)
            .await;
        if redeemed.is_err() {
            // Failed part-way: the transaction rolled back the consumption, so
            // burn the ticket on its own (best effort).
            if let Ok(connection) = self.pool.get().await {
                let _ = connection
                    .execute(
                        "SELECT public.burn_instance_viewer_ticket($1)",
                        &[&ticket.as_slice()],
                    )
                    .await;
            }
        }
        redeemed
    }

    async fn admit_viewer_session(
        &self,
        session: &[u8; 32],
        origin: &str,
    ) -> Result<Option<ViewerSession>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let row = tx
            .query_opt(
                "SELECT instance,grant_id,principal,project,staff_issuer,staff_subject,
                    extract(epoch FROM expires_at)::bigint FROM public.admit_instance_viewer_session($1,$2)",
                &[&session.as_slice(), &origin],
            )
            .await
            .map_err(sql_error)?;
        match row {
            Some(row) => self.viewer_admitted(&tx, &row).await,
            None => Ok(None),
        }
    }

    async fn end_viewer_session(&self, session: &[u8; 32]) -> Result<()> {
        let connection = self.pool.get().await.map_err(pool_error)?;
        connection
            .execute(
                "SELECT public.end_instance_viewer_session($1)",
                &[&session.as_slice()],
            )
            .await
            .map_err(sql_error)?;
        Ok(())
    }
}

impl PostgresStore {
    async fn redeem_viewer_ticket_once(
        &self,
        ticket: &[u8; 32],
        origin: &str,
        session: &[u8; 32],
        request_id: &str,
    ) -> Result<Option<ViewerSession>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let row = tx
            .query_opt(
                "SELECT instance,grant_id,principal,project,staff_issuer,staff_subject,
                    extract(epoch FROM expires_at)::bigint
                    FROM public.redeem_instance_viewer_ticket($1,$2,$3)",
                &[&ticket.as_slice(), &origin, &session.as_slice()],
            )
            .await
            .map_err(sql_error)?;
        let admitted = match row {
            Some(row) => self.viewer_admitted(&tx, &row).await?,
            None => None,
        };
        // The ticket stays consumed either way. A session IAM refused ends now
        // and leaves no `open` event; an admitted one records it.
        let statement = if admitted.is_some() {
            "SELECT public.record_instance_viewer_open($1,$2)"
        } else {
            "SELECT public.end_instance_viewer_session($1),$2::text"
        };
        tx.execute(statement, &[&session.as_slice(), &request_id])
            .await
            .map_err(sql_error)?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            instance = admitted.as_ref().map(|session| session.instance.as_str()),
            user = admitted.as_ref().map(|session| session.user.as_str()),
            admitted = admitted.is_some(),
            request_id,
            "instance viewer ticket redeemed"
        );
        Ok(admitted)
    }

    /// A session row (instance, grant, principal, project, staff issuer, staff
    /// subject, expiry): operator sessions are admitted by the SQL checks
    /// alone; customer sessions also need `instances.viewer.open` on the
    /// project now.
    async fn viewer_admitted(
        &self,
        tx: &Transaction<'_>,
        row: &Row,
    ) -> Result<Option<ViewerSession>> {
        let instance: i64 = row.try_get(0).map_err(sql_error)?;
        let principal: Option<i64> = row.try_get(2).map_err(sql_error)?;
        let project: Option<i64> = row.try_get(3).map_err(sql_error)?;
        let issuer: Option<String> = row.try_get(4).map_err(sql_error)?;
        let staff: Option<String> = row.try_get(5).map_err(sql_error)?;
        let expires_at: i64 = row.try_get(6).map_err(sql_error)?;
        let (user, operator) = match (principal, project, issuer, staff) {
            (Some(principal), Some(project), None, None) => {
                let project = Project(project);
                Self::bind_policy_subject(tx, principal, &project).await?;
                match self.authorize(tx, principal, &project, VIEWER_OPEN).await {
                    Ok(()) => (format!("principal:{principal}"), false),
                    Err(error) if error.code == FailureCode::Forbidden => return Ok(None),
                    Err(error) => return Err(error),
                }
            }
            (None, None, Some(issuer), Some(subject)) => (staff_user(&issuer, &subject), true),
            _ => return Ok(None),
        };
        Ok(Some(ViewerSession {
            instance: instance.to_string(),
            operator,
            user,
            expires_at,
        }))
    }
}

/// `staff:<issuer digest>:<subject>`: the same subject at two issuers stays two users.
fn staff_user(issuer: &str, subject: &str) -> String {
    use sha2::Digest as _;
    let digest = hex::encode(sha2::Sha256::digest(issuer.as_bytes()));
    format!("staff:{}:{subject}", &digest[..16])
}

#[async_trait::async_trait]
impl OfferingStore for InstallationConfig {
    async fn operator_instances(
        &self,
        state: Option<&str>,
        offering: Option<&str>,
        organization: Option<i64>,
        after: i64,
    ) -> anyhow::Result<Value> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.operator_list_instances($1,$2,$3,$4)",
                &[&state, &offering, &organization, &after],
            )
            .await?
            .try_get(0)?)
    }

    async fn operator_instance_viewer(&self, instance: i64) -> anyhow::Result<Option<Value>> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.operator_read_instance_viewer($1)",
                &[&instance],
            )
            .await?
            .try_get(0)?)
    }

    async fn operator_revoke_unlisted_viewer_grants(
        &self,
        issuer: &str,
        subjects: &[String],
        request_id: &str,
    ) -> anyhow::Result<i32> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.operator_revoke_unlisted_viewer_grants($1,$2,$3)",
                &[&issuer, &subjects, &request_id],
            )
            .await?
            .try_get(0)?)
    }

    async fn operator_grant_instance_viewer(
        &self,
        instance: i64,
        reason: &str,
        staff: IdentityBinding<'_>,
        request_id: &str,
        fresh_mfa: bool,
    ) -> anyhow::Result<OperatorViewer> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let (issuer, subject) = (staff.issuer().to_owned(), staff.subject().to_owned());
        super::installation_config::bind_staff(&*tx, Some(staff)).await?;
        let status: Option<i64> = tx
            .query_one(
                "SELECT public.operator_grant_instance_viewer($1,$2,$3,$4)",
                &[&instance, &reason, &request_id, &fresh_mfa],
            )
            .await?
            .try_get(0)?;
        tx.commit().await?;
        let outcome = match status {
            Some(grant) if grant > 0 => OperatorViewer::Granted(grant),
            Some(-1) => OperatorViewer::Disabled,
            Some(-2) => OperatorViewer::NotApproved,
            Some(-3 | -5) => OperatorViewer::NoGrant,
            Some(-4) => OperatorViewer::Blocked,
            _ => OperatorViewer::Unknown,
        };
        tracing::warn!(
            instance,
            ?outcome,
            staff_issuer = issuer,
            staff_subject = subject,
            request_id,
            "operator instance viewer grant"
        );
        Ok(outcome)
    }

    async fn operator_revoke_instance_viewer(
        &self,
        instance: i64,
        staff: IdentityBinding<'_>,
        request_id: &str,
    ) -> anyhow::Result<bool> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let subject = staff.subject().to_owned();
        super::installation_config::bind_staff(&*tx, Some(staff)).await?;
        let revoked: bool = tx
            .query_one(
                "SELECT public.operator_revoke_instance_viewer($1,$2)",
                &[&instance, &request_id],
            )
            .await?
            .try_get(0)?;
        tx.commit().await?;
        tracing::warn!(
            instance,
            revoked,
            staff_subject = subject,
            request_id,
            "operator instance viewer grant revoked"
        );
        Ok(revoked)
    }

    async fn operator_instance_viewer_ticket(
        &self,
        instance: i64,
        ticket: &[u8; 32],
        origin: &str,
        staff: IdentityBinding<'_>,
        request_id: &str,
    ) -> anyhow::Result<OperatorViewer> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        super::installation_config::bind_staff(&*tx, Some(staff)).await?;
        let status: i32 = tx
            .query_one(
                "SELECT public.operator_instance_viewer_ticket($1,$2,$3,$4)",
                &[&instance, &ticket.as_slice(), &origin, &request_id],
            )
            .await?
            .try_get(0)?;
        tx.commit().await?;
        Ok(match status {
            1 => OperatorViewer::Issued,
            -1 => OperatorViewer::Disabled,
            -2 => OperatorViewer::NotApproved,
            _ => OperatorViewer::NoGrant,
        })
    }

    async fn operator_instance(&self, instance: i64) -> anyhow::Result<Option<Value>> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one("SELECT public.operator_read_instance($1)", &[&instance])
            .await?
            .try_get(0)?)
    }

    async fn resume_instance_delete(
        &self,
        instance: i64,
        staff: IdentityBinding<'_>,
        request_id: &str,
    ) -> anyhow::Result<ResumeDelete> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        super::installation_config::bind_staff(&*tx, Some(staff)).await?;
        let resumed = match tx
            .query_one(
                "SELECT public.operator_resume_instance_delete($1,$2)",
                &[&instance, &request_id],
            )
            .await
        {
            Ok(row) => match row.try_get::<_, Option<bool>>(0)? {
                Some(true) => ResumeDelete::Resumed,
                Some(false) => ResumeDelete::NotPaused,
                None => ResumeDelete::Missing,
            },
            Err(err)
                if err.code() == Some(&tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE) =>
            {
                return Ok(ResumeDelete::PermissionDenied);
            }
            Err(err) => return Err(err.into()),
        };
        tx.commit().await?;
        Ok(resumed)
    }

    async fn offerings(&self) -> anyhow::Result<Value> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one("SELECT public.operator_list_offerings()", &[])
            .await?
            .try_get(0)?)
    }

    async fn create_offering(
        &self,
        offering: &NewOffering<'_>,
        staff: IdentityBinding<'_>,
        request_id: &str,
    ) -> anyhow::Result<Option<i64>> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        super::installation_config::bind_staff(&*tx, Some(staff)).await?;
        let candidate = self.ids.next().await?.to_string();
        tx.query_one(
            "SELECT set_config('cloud.candidate_id',$1,true)",
            &[&candidate],
        )
        .await?;
        let id: Option<i64> = tx
            .query_one(
                "SELECT public.operator_create_offering($1,$2,$3,$4,$5)",
                &[
                    &offering.slug,
                    &offering.name,
                    &offering.visibility,
                    &offering.saas_mode,
                    &request_id,
                ],
            )
            .await?
            .try_get(0)?;
        tx.commit().await?;
        tracing::info!(offering = id, request_id, "offering created");
        Ok(id)
    }

    async fn edit_offering(
        &self,
        offering: i64,
        edit: &OfferingEdit<'_>,
        staff: IdentityBinding<'_>,
        keyring: bool,
        request_id: &str,
    ) -> anyhow::Result<EditOutcome> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        super::installation_config::bind_staff(&*tx, Some(staff)).await?;
        let status: i32 = tx
            .query_one(
                "SELECT public.operator_edit_offering($1,$2,$3,$4,$5,$6,$7)",
                &[
                    &offering,
                    &edit.expected_version,
                    &edit.name,
                    &edit.visibility,
                    &edit.saas_mode,
                    &keyring,
                    &request_id,
                ],
            )
            .await?
            .try_get(0)?;
        let outcome = match status {
            1.. => EditOutcome::Updated(status),
            0 => EditOutcome::Unknown,
            -1 => EditOutcome::PlanMismatch,
            -2 => EditOutcome::KeyringMissing,
            -3 => EditOutcome::SaasViewer,
            -4 => EditOutcome::Stale,
            -5 => EditOutcome::PlanActive,
            -6 => EditOutcome::PlanMissing,
            _ => anyhow::bail!("unexpected offering edit status {status}"),
        };
        tx.commit().await?;
        tracing::info!(
            offering,
            expected_version = edit.expected_version,
            ?outcome,
            request_id,
            "offering edit"
        );
        Ok(outcome)
    }

    async fn add_offering_revision(
        &self,
        offering: i64,
        spec: &Value,
        staff: IdentityBinding<'_>,
        request_id: &str,
    ) -> anyhow::Result<Option<i32>> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        super::installation_config::bind_staff(&*tx, Some(staff)).await?;
        let revision: Option<i32> = tx
            .query_one(
                "SELECT public.operator_add_offering_revision($1,$2,$3)",
                &[&offering, spec, &request_id],
            )
            .await?
            .try_get(0)?;
        tx.commit().await?;
        tracing::info!(offering, revision, request_id, "offering revision added");
        Ok(revision)
    }

    async fn activate_offering_revision(
        &self,
        offering: i64,
        revision: i32,
        staff: IdentityBinding<'_>,
        keyring: bool,
        request_id: &str,
    ) -> anyhow::Result<Activation> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let (issuer, subject) = (staff.issuer().to_owned(), staff.subject().to_owned());
        super::installation_config::bind_staff(&*tx, Some(staff)).await?;
        let status: i32 = tx
            .query_one(
                "SELECT public.operator_activate_offering_revision($1,$2,$3,$4)",
                &[&offering, &revision, &request_id, &keyring],
            )
            .await?
            .try_get(0)?;
        tx.commit().await?;
        let activation = match status {
            1 => Activation::Activated,
            -1 => Activation::PlanMismatch,
            -2 => Activation::KeyringMissing,
            -3 => Activation::SaasViewer,
            _ => Activation::Unknown,
        };
        tracing::info!(
            offering,
            revision,
            ?activation,
            staff_issuer = issuer,
            staff_subject = subject,
            request_id,
            "offering revision activation"
        );
        Ok(activation)
    }
}

/// Customer secret reveal under the dedicated `spitzli_reveal` login
/// (`CLOUD_REVEAL_DSN`, api only). The role executes only
/// `reveal_instance_secret`; a login that also holds another runtime role,
/// such as `spitzli_operator_reveal`, is refused at startup.
pub struct InstanceReveal {
    pool: Pool,
}

/// Operator break-glass reveal under the dedicated `spitzli_operator_reveal`
/// login (`CLOUD_OPERATOR_REVEAL_DSN`, config-serve only). The role executes
/// only `operator_reveal_instance_secret`.
pub struct OperatorInstanceReveal {
    pool: Pool,
}

impl OperatorInstanceReveal {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        Ok(Self {
            pool: super::runtime_pool(dsn, "spitzli_operator_reveal").await?,
        })
    }
}

impl InstanceReveal {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        Ok(Self {
            pool: super::runtime_pool(dsn, "spitzli_reveal").await?,
        })
    }

    /// Customer reveal for a principal and project the API role already
    /// authorized. Commits the reveal (and consumes a reveal-once secret)
    /// only after the ciphertext opened.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn customer(
        &self,
        actor: &Actor,
        principal: i64,
        project: i64,
        id: i64,
        field: &str,
        sealer: &dyn SecretSealer,
        request_id: &str,
    ) -> Result<String> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        tx.query_one(
            "SELECT set_config('cloud.issuer',$1,true),set_config('cloud.subject',$2,true),
                set_config('cloud.principal',$3,true),set_config('cloud.project',$4,true)",
            &[
                &actor.issuer,
                &actor.subject,
                &principal.to_string(),
                &project.to_string(),
            ],
        )
        .await
        .map_err(sql_error)?;
        let row = tx
            .query_one(
                "SELECT * FROM public.reveal_instance_secret($1,$2,$3)",
                &[&id, &field, &request_id],
            )
            .await
            .map_err(sql_error)?;
        match row.try_get::<_, &str>(0).map_err(sql_error)? {
            "ok" => {}
            "denied" => return Err(forbidden("organizationRole")),
            "revealed" => return Err(conflict("revealed")),
            "deleting" => return Err(conflict("state")),
            _ => return Err(FailureCode::NotFound.into()),
        }
        let plaintext = open_revealed(sealer, id, field, &row).map_err(sealing)?;
        tx.commit().await.map_err(sql_error)?;
        Ok(plaintext)
    }
}

#[async_trait::async_trait]
impl OperatorSecretReveal for OperatorInstanceReveal {
    async fn reveal_instance_secret(
        &self,
        instance: i64,
        field: &str,
        reason: &str,
        staff: IdentityBinding<'_>,
        sealer: &dyn SecretSealer,
        request_id: &str,
    ) -> anyhow::Result<OperatorReveal> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let issuer = staff.issuer().to_owned();
        let subject = staff.subject().to_owned();
        super::installation_config::bind_staff(&*tx, Some(staff)).await?;
        let row = tx
            .query_one(
                "SELECT * FROM public.operator_reveal_instance_secret($1,$2,$3,$4)",
                &[&instance, &field, &reason, &request_id],
            )
            .await?;
        let result = match row.try_get::<_, &str>(0)? {
            "ok" => OperatorReveal::Value(open_revealed(sealer, instance, field, &row)?),
            "denied" => OperatorReveal::Denied,
            "deleting" => OperatorReveal::Deleting,
            _ => OperatorReveal::Missing,
        };
        // A failed open returned above: the transaction rolls back and no
        // audit event or granted log line exists for it.
        tx.commit().await?;
        tracing::warn!(
            instance,
            field,
            staff_issuer = issuer,
            staff_subject = subject,
            request_id,
            granted = matches!(result, OperatorReveal::Value(_)),
            "operator instance secret reveal"
        );
        Ok(result)
    }
}
