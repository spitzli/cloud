use deadpool_postgres::Transaction;
use serde_json::{Map, Value};
pub(super) use spitzli_storage::instances::*;
use tokio_postgres::Row;
use wire::cloud::FailureCode;

use super::{PostgresStore, installation_config::InstallationConfig, snowflake};
use crate::{
    domain::{
        Error, Project, Result,
        offering::{OfferingSpec, secret_aad},
    },
    identity::{AccountActor, IdentityBinding},
    pool_error, sql_error,
    workspaces::AccountPage,
};

const READ: &str = "instances.read";
/// Account tokens carry only this scope; IAM decides the instance permission.
const ACCOUNT_ACTION: &str = "account.workspaces";
const COLUMNS: &str = "id,project,offering,revision,slug,state,desired_generation,observed_generation,
    progress,address,extract(epoch FROM delete_after)::bigint,extract(epoch FROM created_at)::bigint";

fn instance(row: &Row, org: i64) -> Result<Instance> {
    let get = |index| row.try_get::<_, i64>(index).map_err(sql_error);
    Ok(Instance {
        id: get(0)?.to_string(),
        organization: org.to_string(),
        project: get(1)?.to_string(),
        offering: row.try_get(2).map_err(sql_error)?,
        revision: row.try_get(3).map_err(sql_error)?,
        slug: row.try_get(4).map_err(sql_error)?,
        state: row.try_get(5).map_err(sql_error)?,
        desired_generation: get(6)?,
        observed_generation: get(7)?,
        progress: row.try_get(8).map_err(sql_error)?,
        address: row.try_get(9).map_err(sql_error)?,
        delete_after: row.try_get(10).map_err(sql_error)?,
        created_at: get(11)?,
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

    /// Resolve the instance inside the caller's organization, then authorize its project.
    async fn instance_scope(
        &self,
        tx: &Transaction<'_>,
        actor: &AccountActor,
        org: i64,
        id: i64,
        action: &str,
    ) -> Result<i64> {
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
        self.authorize_instance_project(tx, actor, project, action)
            .await
    }

    async fn read_instance(tx: &Transaction<'_>, org: i64, id: i64) -> Result<InstanceDetail> {
        let row = tx
            .query_opt(
                &format!("SELECT {COLUMNS},spec,entries,secrets FROM public.read_instance($1)"),
                &[&id],
            )
            .await
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        Ok(InstanceDetail {
            instance: instance(&row, org)?,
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
        after: i64,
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
                &format!("SELECT {COLUMNS} FROM public.list_instances($1,$2,$3)"),
                &[&org, &visible, &after],
            )
            .await
            .map_err(sql_error)?;
        let items = rows
            .iter()
            .map(|row| instance(row, org))
            .collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(items, |item| &item.id))
    }

    async fn instance(&self, actor: &AccountActor, org: i64, id: i64) -> Result<InstanceDetail> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        self.instance_scope(&tx, actor, org, id, READ).await?;
        Self::read_instance(&tx, org, id).await
    }

    async fn create_instance(
        &self,
        actor: &AccountActor,
        org: i64,
        input: NewInstance<'_>,
        sealer: &dyn SecretSealer,
        request_id: &str,
    ) -> Result<InstanceDetail> {
        let id = snowflake::next_detached(&self.pool).await?;
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = self
            .authorize_instance_project(&tx, actor, input.project, "instances.create")
            .await?;
        let offering = tx
            .query_opt(
                "SELECT id,revision,spec FROM public.instance_offering($1)",
                &[&input.offering],
            )
            .await
            .map_err(sql_error)?
            .ok_or_else(|| Error::invalid("offering"))?;
        let offering_id: i64 = offering.try_get(0).map_err(sql_error)?;
        let revision: i32 = offering.try_get(1).map_err(sql_error)?;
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
            Some(-2) => {
                return Err(Error {
                    code: FailureCode::Forbidden,
                    field: Some("values"),
                });
            }
            _ => return Err(FailureCode::NotFound.into()),
        }
        let created = Self::read_instance(&tx, org, id).await?;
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
    ) -> Result<InstanceDetail> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = self
            .instance_scope(&tx, actor, org, id, "instances.update")
            .await?;
        let spec = Self::locked_spec(&tx, id).await?;
        let (expected, entries, action) = match change {
            InstanceChange::Values { expected, values } => (
                expected,
                Entries::submitted(&spec, values, sealer, id, expected + 1)?,
                "values",
            ),
            InstanceChange::Regenerate { expected, field } => {
                spec.generated(field)
                    .ok_or_else(|| Error::invalid("field"))?;
                let mut entries = Entries::default();
                entries.generate(&spec, sealer, id, expected + 1, Some(field), "regenerate")?;
                (expected, entries, "regenerate")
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
            Some(-2) => {
                return Err(Error {
                    code: FailureCode::Forbidden,
                    field: Some("values"),
                });
            }
            Some(-3) => return Err(conflict("state")),
            Some(generation) if generation > 0 => generation,
            _ => return Err(FailureCode::NotFound.into()),
        };
        let changed = Self::read_instance(&tx, org, id).await?;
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
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = self
            .instance_scope(&tx, actor, org, id, "instances.secrets.reveal")
            .await?;
        let row = tx
            .query_one(
                "SELECT * FROM public.reveal_instance_secret($1,$2,$3)",
                &[&id, &field, &request_id],
            )
            .await
            .map_err(sql_error)?;
        match row.try_get::<_, &str>(0).map_err(sql_error)? {
            "ok" => {}
            "denied" => return Err(FailureCode::Forbidden.into()),
            "revealed" => return Err(conflict("revealed")),
            _ => return Err(FailureCode::NotFound.into()),
        }
        let revision: i64 = row.try_get(4).map_err(sql_error)?;
        let sealed = Sealed {
            key_id: row.try_get(1).map_err(sql_error)?,
            nonce: row.try_get(2).map_err(sql_error)?,
            ciphertext: row.try_get(3).map_err(sql_error)?,
        };
        let plaintext = sealer
            .open(&secret_aad(id, field, revision), &sealed)
            .map_err(sealing)?;
        let plaintext = String::from_utf8(plaintext).map_err(|_| FailureCode::Unavailable)?;
        tx.commit().await.map_err(sql_error)?;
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
        request_id: &str,
    ) -> Result<InstanceDetail> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = self
            .instance_scope(&tx, actor, org, id, "instances.delete")
            .await?;
        let status: Option<i32> = tx
            .query_one(
                "SELECT public.delete_instance($1,$2,$3)",
                &[&id, &confirm_slug, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        match status {
            Some(1) => {}
            Some(0) => return Err(Error::invalid("confirm")),
            Some(-3) => return Err(conflict("state")),
            _ => return Err(FailureCode::NotFound.into()),
        }
        let deleting = Self::read_instance(&tx, org, id).await?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            instance = id,
            organization = org,
            principal,
            request_id,
            "instance deletion requested"
        );
        Ok(deleting)
    }

    async fn instance_secret_events(
        &self,
        actor: &AccountActor,
        org: i64,
        id: i64,
        after: i64,
    ) -> Result<AccountPage<SecretEvent>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        self.instance_scope(&tx, actor, org, id, READ).await?;
        let rows = tx
            .query(
                "SELECT id,field,action,actor,operator,reason,revision,request_id,
                    extract(epoch FROM at)::bigint FROM public.list_instance_secret_events($1,$2)",
                &[&id, &after],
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
        Ok(AccountPage::new(items, |item| &item.id))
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

    async fn operator_instance(&self, instance: i64) -> anyhow::Result<Option<Value>> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one("SELECT public.operator_read_instance($1)", &[&instance])
            .await?
            .try_get(0)?)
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
        staff: Option<IdentityBinding<'_>>,
        request_id: &str,
    ) -> anyhow::Result<Option<i64>> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        super::installation_config::bind_staff(&*tx, staff).await?;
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

    async fn add_offering_revision(
        &self,
        offering: i64,
        spec: &Value,
        staff: Option<IdentityBinding<'_>>,
        request_id: &str,
    ) -> anyhow::Result<Option<i32>> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        super::installation_config::bind_staff(&*tx, staff).await?;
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
        staff: Option<IdentityBinding<'_>>,
        request_id: &str,
    ) -> anyhow::Result<bool> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        super::installation_config::bind_staff(&*tx, staff).await?;
        let activated: bool = tx
            .query_one(
                "SELECT public.operator_activate_offering_revision($1,$2,$3)",
                &[&offering, &revision, &request_id],
            )
            .await?
            .try_get(0)?;
        tx.commit().await?;
        tracing::info!(
            offering,
            revision,
            activated,
            request_id,
            "offering revision activation"
        );
        Ok(activated)
    }

    async fn reveal_instance_secret(
        &self,
        instance: i64,
        field: &str,
        reason: &str,
        staff: IdentityBinding<'_>,
        request_id: &str,
    ) -> anyhow::Result<OperatorReveal> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let issuer = staff.issuer();
        let subject = staff.subject();
        super::installation_config::bind_staff(&*tx, Some(staff)).await?;
        let row = tx
            .query_one(
                "SELECT * FROM public.operator_reveal_instance_secret($1,$2,$3,$4)",
                &[&instance, &field, &reason, &request_id],
            )
            .await?;
        let result = match row.try_get::<_, &str>(0)? {
            "ok" => OperatorReveal::Sealed {
                sealed: Sealed {
                    key_id: row.try_get(1)?,
                    nonce: row.try_get(2)?,
                    ciphertext: row.try_get(3)?,
                },
                revision: row.try_get(4)?,
            },
            "denied" => OperatorReveal::Denied,
            _ => OperatorReveal::Missing,
        };
        tx.commit().await?;
        tracing::warn!(
            instance,
            field,
            staff_issuer = issuer,
            staff_subject = subject,
            request_id,
            granted = matches!(result, OperatorReveal::Sealed { .. }),
            "operator instance secret reveal"
        );
        Ok(result)
    }
}
