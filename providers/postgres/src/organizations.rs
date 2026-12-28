use crate::pool_error;
use crate::sql_error;
use deadpool_postgres::Transaction;
use sha2::{Digest, Sha256};
pub(super) use spitzli_storage::organizations::*;
use spitzli_storage::pagination::PageRequest;
use tokio_postgres::Row;
use wire::cloud::FailureCode;

use super::{
    PostgresStore, snowflake, workspace_members::normalized_email, workspaces::AccountPage,
};
use crate::{
    domain::{Error, Result},
    identity::AccountActor,
};

const ACTION: &str = "account.workspaces";

fn organization(row: &Row) -> Result<Organization> {
    Ok(Organization {
        id: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
        name: row.try_get(1).map_err(sql_error)?,
        slug: row.try_get(2).map_err(sql_error)?,
        role: row.try_get(3).map_err(sql_error)?,
    })
}

fn workspace(id: i64, name: String, organization: Option<i64>) -> OwnedWorkspace {
    OwnedWorkspace {
        id: id.to_string(),
        name,
        personal: organization.is_none(),
        organization_id: organization.map(|id| id.to_string()),
    }
}

fn name(value: &str) -> Result<&str> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > 100 || value.chars().any(char::is_control) {
        return Err(Error::invalid("name"));
    }
    Ok(value)
}

fn slug(value: &str) -> Result<&str> {
    let value = value.trim();
    if value.is_empty()
        || value.len() > 48
        || value.starts_with('-')
        || value.ends_with('-')
        || !value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(Error::invalid("slug"));
    }
    Ok(value)
}

fn role(value: &str) -> Result<&str> {
    match value {
        "owner" | "admin" | "member" => Ok(value),
        _ => Err(Error::invalid("role")),
    }
}

async fn account(tx: &Transaction<'_>, actor: &AccountActor) -> Result<i64> {
    let id = PostgresStore::bind_actor(tx, actor.actor(), ACTION, None)
        .await?
        .ok_or(FailureCode::Forbidden)?;
    tx.query_opt(
        "SELECT id FROM principals WHERE id=$1 AND kind='user'",
        &[&id],
    )
    .await
    .map_err(sql_error)?
    .ok_or(FailureCode::Forbidden)?;
    Ok(id)
}

async fn require_organization(tx: &Transaction<'_>, id: i64) -> Result<Organization> {
    organization(
        &tx.query_opt(
            "SELECT * FROM public.list_cloud_organizations($1,0)",
            &[&id],
        )
        .await
        .map_err(sql_error)?
        .ok_or(FailureCode::NotFound)?,
    )
}

fn mutation(result: Option<i32>, conflict: &'static str) -> Result<()> {
    match result {
        Some(1) => Ok(()),
        Some(0) => Err(Error {
            code: FailureCode::Busy,
            field: Some(conflict),
        }),
        _ => Err(FailureCode::NotFound.into()),
    }
}

async fn customer_setup(tx: &Transaction<'_>) -> Result<CustomerSetup> {
    let row = tx
        .query_opt("SELECT * FROM public.customer_invitation()", &[])
        .await
        .map_err(sql_error)?
        .ok_or(FailureCode::NotFound)?;
    let id = |index: usize| -> Result<Option<String>> {
        Ok(row
            .try_get::<_, Option<i64>>(index)
            .map_err(sql_error)?
            .map(|id| id.to_string()))
    };
    Ok(CustomerSetup {
        name: row.try_get(0).map_err(sql_error)?,
        slug: row.try_get(1).map_err(sql_error)?,
        state: row.try_get(2).map_err(sql_error)?,
        organization: id(3)?,
        project: id(4)?,
        provisioning: row.try_get(5).map_err(sql_error)?,
        role: row.try_get(6).map_err(sql_error)?,
    })
}

fn onboarding_conflict(status: i32) -> Option<Error> {
    let field = match status {
        -3 => "invitation",
        -2 => "onboardingRecovery",
        -1 => "slug",
        0 => "operationKey",
        _ => return None,
    };
    Some(Error {
        code: FailureCode::IdempotencyConflict,
        field: Some(field),
    })
}

impl PostgresStore {
    pub async fn with_organization_only(mut self, enabled: bool) -> anyhow::Result<Self> {
        let client = self.pool.get().await?;
        let row = client
            .query_one(
                "SELECT public.verify_workspace_ownership_policy($1)",
                &[&enabled],
            )
            .await?;
        anyhow::ensure!(
            row.get::<_, bool>(0),
            "workspace ownership policy differs from configuration or personal workspaces already exist"
        );
        self.organization_only = enabled;
        Ok(self)
    }
}

#[async_trait::async_trait]
impl OrganizationStore for PostgresStore {
    async fn onboard_organization(
        &self,
        actor: &AccountActor,
        input: OrganizationOnboarding<'_>,
        request_id: &str,
    ) -> Result<OnboardedOrganization> {
        if !self.organization_only {
            return Err(FailureCode::NotFound.into());
        }
        if !(16..=128).contains(&input.key.len())
            || !input
                .key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(Error::invalid("operationKey"));
        }
        let org_name = name(input.name)?;
        let org_slug = slug(input.slug)?;
        let workspace_name = name(input.workspace)?;
        let project_name = name(input.project)?;
        if project_name.chars().count() > 80 {
            return Err(Error::invalid("project"));
        }
        let email = actor
            .email()
            .and_then(normalized_email)
            .ok_or(FailureCode::Forbidden)?;
        let mut hash = Sha256::new();
        for field in [org_name, org_slug, workspace_name, project_name] {
            hash.update((field.len() as u32).to_be_bytes());
            hash.update(field);
        }
        let digest: [u8; 32] = hash.finalize().into();
        let mut client = self.pool.get().await.map_err(pool_error)?;
        let allocation = client.transaction().await.map_err(sql_error)?;
        let [principal, org, workspace, project] = snowflake::reserve(&allocation).await?;
        allocation.commit().await.map_err(sql_error)?;
        let tx = client.transaction().await.map_err(sql_error)?;
        PostgresStore::bind_actor(&tx, actor.actor(), ACTION, None).await?;
        tx.query_one(
            "SELECT set_config('cloud.saas_plan',$1,true),set_config('cloud.saas_request',$2,true)",
            &[&input.saas_plan.unwrap_or_default(), &request_id],
        )
        .await
        .map_err(sql_error)?;
        let row = tx
            .query_opt(
                "SELECT * FROM public.onboard_organization($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
                &[
                    &principal,
                    &org,
                    &workspace,
                    &project,
                    &input.key,
                    &&digest[..],
                    &org_name,
                    &org_slug,
                    &workspace_name,
                    &project_name,
                    &email,
                    &request_id,
                ],
            )
            .await
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        let status: i32 = row.try_get(0).map_err(sql_error)?;
        if let Some(conflict) = onboarding_conflict(status) {
            return Err(conflict);
        }
        let organization: i64 = row.try_get(1).map_err(sql_error)?;
        let admission = tx
            .query_one(
                "SELECT public.onboarding_saas_state($1), public.instance_slug_reserved_prefix($2)",
                &[&organization, &org_slug],
            )
            .await
            .map_err(sql_error)?;
        let provisioning: Option<String> = admission.try_get(0).map_err(sql_error)?;
        // Roll back only a new SaaS instance. Preserve legacy onboarding and
        // idempotent receipts issued before a prefix was reserved.
        if status == 1
            && provisioning.as_deref() == Some("provisioning")
            && admission.try_get::<_, bool>(1).map_err(sql_error)?
        {
            return Err(Error::invalid("reservedSlugPrefix"));
        }
        let result = OnboardedOrganization {
            provisioning,
            organization: organization.to_string(),
            workspace: row.try_get::<_, i64>(2).map_err(sql_error)?.to_string(),
            project: row.try_get::<_, i64>(3).map_err(sql_error)?.to_string(),
        };
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            organization = result.organization,
            workspace = result.workspace,
            project = result.project,
            request_id,
            replay = (status == 2),
            "organization onboarding recorded"
        );
        Ok(result)
    }

    async fn account_organization_admitted(&self, issuer: &str, external_id: &str) -> Result<bool> {
        self.pool
            .get()
            .await
            .map_err(pool_error)?
            .query_one(
                "SELECT public.account_organization_admitted($1,$2)",
                &[&issuer, &external_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)
    }

    async fn customer_setup(&self, actor: &AccountActor) -> Result<CustomerSetup> {
        let mut client = self.pool.get().await.map_err(pool_error)?;
        let tx = client.transaction().await.map_err(sql_error)?;
        PostgresStore::bind_actor(&tx, actor.actor(), ACTION, None).await?;
        customer_setup(&tx).await
    }

    async fn join_customer_invitation(
        &self,
        actor: &AccountActor,
        request_id: &str,
    ) -> Result<CustomerSetup> {
        if !self.organization_only {
            return Err(FailureCode::NotFound.into());
        }
        let email = actor
            .email()
            .and_then(normalized_email)
            .ok_or(FailureCode::Forbidden)?;
        let mut client = self.pool.get().await.map_err(pool_error)?;
        // Read first: accounts without an open invitation reserve no IDs and take
        // no onboarding lock; a joined or started invitation only reports its state.
        {
            let read = client.transaction().await.map_err(sql_error)?;
            PostgresStore::bind_actor(&read, actor.actor(), ACTION, None).await?;
            let setup = customer_setup(&read).await?;
            if setup.state != "invited" {
                return Ok(setup);
            }
        }
        let allocation = client.transaction().await.map_err(sql_error)?;
        let [principal, org, workspace, project] = snowflake::reserve(&allocation).await?;
        allocation.commit().await.map_err(sql_error)?;
        let tx = client.transaction().await.map_err(sql_error)?;
        PostgresStore::bind_actor(&tx, actor.actor(), ACTION, None).await?;
        let row = tx
            .query_opt(
                "SELECT * FROM public.join_customer_invitation($1,$2,$3,$4,$5,$6,$7)",
                &[
                    &principal,
                    &org,
                    &workspace,
                    &project,
                    &email,
                    &actor.organization(),
                    &request_id,
                ],
            )
            .await
            .map_err(sql_error)?;
        let Some(row) = row else {
            // An invitation that expired meanwhile is recorded as expired.
            tx.commit().await.map_err(sql_error)?;
            return Err(FailureCode::NotFound.into());
        };
        let status: i32 = row.try_get(0).map_err(sql_error)?;
        if let Some(conflict) = onboarding_conflict(status) {
            // Keep the refusal event; the refused join created nothing else.
            tx.commit().await.map_err(sql_error)?;
            tracing::warn!(request_id, status, "customer invitation join refused");
            return Err(conflict);
        }
        let setup = customer_setup(&tx).await?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            organization = setup.organization,
            request_id,
            replay = (status == 2),
            "customer invitation joined"
        );
        Ok(setup)
    }

    async fn start_customer_setup(
        &self,
        actor: &AccountActor,
        saas_plan: Option<&str>,
        request_id: &str,
    ) -> Result<CustomerSetup> {
        let mut client = self.pool.get().await.map_err(pool_error)?;
        let tx = client.transaction().await.map_err(sql_error)?;
        PostgresStore::bind_actor(&tx, actor.actor(), ACTION, None).await?;
        tx.query_one(
            "SELECT set_config('cloud.saas_plan',$1,true)",
            &[&saas_plan.unwrap_or_default()],
        )
        .await
        .map_err(sql_error)?;
        let status: i32 = tx
            .query_one("SELECT public.start_customer_setup($1)", &[&request_id])
            .await
            .map_err(sql_error)?
            .try_get::<_, Option<i32>>(0)
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        let refusal = match status {
            -6 => Some(Error {
                code: FailureCode::OfferingUnavailable,
                field: Some("saasPlan"),
            }),
            -7 => Some(Error {
                code: FailureCode::IdempotencyConflict,
                field: Some("slug"),
            }),
            -8 => Some(Error {
                code: FailureCode::Busy,
                field: Some("instanceDeleting"),
            }),
            -9 => Some(Error {
                code: FailureCode::OfferingUnavailable,
                field: Some("saasPlanMismatch"),
            }),
            _ => onboarding_conflict(status),
        };
        if let Some(refusal) = refusal {
            // Keep the refusal event; nothing was ordered.
            tx.commit().await.map_err(sql_error)?;
            tracing::warn!(request_id, status, "customer setup refused");
            return Err(refusal);
        }
        let setup = customer_setup(&tx).await?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            organization = setup.organization,
            request_id,
            replay = (status == 2),
            provisioning = setup.provisioning,
            "customer setup started"
        );
        Ok(setup)
    }

    async fn organizations(
        &self,
        actor: &AccountActor,
        page: PageRequest,
    ) -> Result<AccountPage<Organization>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        account(&tx, actor).await?;
        let rows = tx
            .query(
                "SELECT * FROM public.list_cloud_organizations(NULL,$1)",
                &[&page.after],
            )
            .await
            .map_err(sql_error)?;
        let items = rows.iter().map(organization).collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(page, items, |item| &item.id))
    }

    async fn organization(&self, actor: &AccountActor, id: i64) -> Result<Organization> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        account(&tx, actor).await?;
        require_organization(&tx, id).await
    }

    async fn create_organization(
        &self,
        actor: &AccountActor,
        org_name: &str,
        org_slug: &str,
        request_id: &str,
    ) -> Result<Organization> {
        let name = name(org_name)?;
        let slug = slug(org_slug)?;
        let id = snowflake::next_detached(&self.pool).await?;
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = account(&tx, actor).await?;
        let email = actor
            .email()
            .and_then(normalized_email)
            .ok_or(FailureCode::Forbidden)?;
        let status = tx
            .query_one(
                "SELECT public.create_cloud_organization($1,$2,$3,$4,$5)",
                &[&id, &name, &slug, &email, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        mutation(status, "slug")?;
        let org = require_organization(&tx, id).await?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            organization = id,
            principal,
            request_id,
            "organization created"
        );
        Ok(org)
    }

    async fn update_organization(
        &self,
        actor: &AccountActor,
        id: i64,
        org_name: Option<&str>,
        org_slug: Option<&str>,
        request_id: &str,
    ) -> Result<Organization> {
        if org_name.is_none() && org_slug.is_none() {
            return Err(Error::invalid("name"));
        }
        let name = org_name.map(name).transpose()?;
        let slug = org_slug.map(slug).transpose()?;
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = account(&tx, actor).await?;
        let status = tx
            .query_one(
                "SELECT public.update_cloud_organization($1,$2,$3,$4)",
                &[&id, &name, &slug, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        mutation(status, "slug")?;
        let org = require_organization(&tx, id).await?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            organization = id,
            principal,
            request_id,
            "organization updated"
        );
        Ok(org)
    }

    async fn archive_organization(
        &self,
        actor: &AccountActor,
        id: i64,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = account(&tx, actor).await?;
        let status = tx
            .query_one(
                "SELECT public.archive_cloud_organization($1,$2)",
                &[&id, &request_id],
            )
            .await
            .map_err(|error| {
                if crate::in_use(&error) {
                    Error {
                        code: FailureCode::Busy,
                        field: Some("instances"),
                    }
                } else {
                    sql_error(error)
                }
            })?
            .try_get(0)
            .map_err(sql_error)?;
        if status == Some(2) {
            return Err(Error {
                code: FailureCode::Busy,
                field: Some("identityOrganization"),
            });
        }
        mutation(status, "workspaces")?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            organization = id,
            principal,
            request_id,
            "organization archived"
        );
        Ok(())
    }

    async fn create_owned_workspace(
        &self,
        actor: &AccountActor,
        organization: Option<i64>,
        workspace_name: &str,
        request_id: &str,
    ) -> Result<OwnedWorkspace> {
        if self.organization_only && organization.is_none() {
            return Err(FailureCode::NotFound.into());
        }
        let name = name(workspace_name)?;
        let id = snowflake::next_detached(&self.pool).await?;
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = account(&tx, actor).await?;
        tx.query_one(
            "SELECT public.create_owned_workspace($1,$2,$3,$4)",
            &[&organization, &id, &name, &request_id],
        )
        .await
        .map_err(sql_error)?
        .try_get::<_, Option<i64>>(0)
        .map_err(sql_error)?
        .ok_or(FailureCode::NotFound)?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            organization,
            workspace = id,
            principal,
            request_id,
            "workspace created"
        );
        Ok(workspace(id, name.to_owned(), organization))
    }

    async fn organization_workspaces(
        &self,
        actor: &AccountActor,
        id: i64,
        page: PageRequest,
    ) -> Result<AccountPage<OwnedWorkspace>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        account(&tx, actor).await?;
        require_organization(&tx, id).await?;
        let rows = tx
            .query(
                "SELECT * FROM public.list_organization_workspaces($1,$2)",
                &[&id, &page.after],
            )
            .await
            .map_err(sql_error)?;
        let items = rows
            .iter()
            .map(|row| {
                Ok(workspace(
                    row.try_get(0).map_err(sql_error)?,
                    row.try_get(1).map_err(sql_error)?,
                    Some(id),
                ))
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(page, items, |item| &item.id))
    }

    async fn organization_members(
        &self,
        actor: &AccountActor,
        id: i64,
        page: PageRequest,
    ) -> Result<AccountPage<OrganizationMember>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        account(&tx, actor).await?;
        require_organization(&tx, id).await?;
        let rows = tx
            .query(
                "SELECT * FROM public.list_organization_members($1,$2)",
                &[&id, &page.after],
            )
            .await
            .map_err(sql_error)?;
        let items = rows
            .iter()
            .map(|row| {
                Ok(OrganizationMember {
                    principal: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
                    email: row.try_get(1).map_err(sql_error)?,
                    role: row.try_get(2).map_err(sql_error)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(page, items, |item| &item.principal))
    }

    async fn change_organization_member(
        &self,
        actor: &AccountActor,
        id: i64,
        member: i64,
        new_role: Option<&str>,
        request_id: &str,
    ) -> Result<()> {
        let new_role = new_role.map(role).transpose()?;
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = account(&tx, actor).await?;
        let status = tx
            .query_one(
                "SELECT public.change_organization_member($1,$2,$3,$4)",
                &[&id, &member, &new_role, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        mutation(status, "lastOwner")?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            organization = id,
            principal,
            member,
            request_id,
            role = new_role,
            "organization membership changed"
        );
        Ok(())
    }

    async fn organization_invitations(
        &self,
        actor: &AccountActor,
        id: i64,
        page: PageRequest,
    ) -> Result<AccountPage<OrganizationInvitation>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        account(&tx, actor).await?;
        let org = require_organization(&tx, id).await?;
        if org.role == "member" {
            return Err(FailureCode::NotFound.into());
        }
        let rows = tx
            .query(
                "SELECT * FROM public.list_organization_invitations($1,$2)",
                &[&id, &page.after],
            )
            .await
            .map_err(sql_error)?;
        let items = rows
            .iter()
            .map(|row| {
                Ok(OrganizationInvitation {
                    id: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
                    email: row.try_get(1).map_err(sql_error)?,
                    role: row.try_get(2).map_err(sql_error)?,
                    expires_at: row.try_get(3).map_err(sql_error)?,
                    status: row.try_get(4).map_err(sql_error)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(page, items, |item| &item.id))
    }

    async fn invite_organization_member(
        &self,
        actor: &AccountActor,
        org: i64,
        email: &str,
        as_role: &str,
        request_id: &str,
    ) -> Result<IssuedInvitation> {
        let email = normalized_email(email).ok_or_else(|| Error::invalid("email"))?;
        let role = role(as_role)?;
        let mut secret = [0; 32];
        getrandom::fill(&mut secret).map_err(|_| FailureCode::Unavailable)?;
        let hash = Sha256::digest(secret);
        let id = snowflake::next_detached(&self.pool).await?;
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = account(&tx, actor).await?;
        let expires_at = tx
            .query_one(
                "SELECT public.invite_organization_member($1,$2,$3,$4,$5,$6)",
                &[&org, &id, &&hash[..], &email, &role, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get::<_, Option<i64>>(0)
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        if expires_at == 0 {
            return Err(Error {
                code: FailureCode::Busy,
                field: Some("email"),
            });
        }
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            organization = org,
            principal,
            invitation = id,
            request_id,
            "organization invitation issued"
        );
        Ok(IssuedInvitation {
            id: id.to_string(),
            token: hex::encode(secret),
            expires_at,
        })
    }

    async fn revoke_organization_invitation(
        &self,
        actor: &AccountActor,
        org: i64,
        invitation: i64,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = account(&tx, actor).await?;
        tx.query_one(
            "SELECT public.revoke_organization_invitation($1,$2,$3)",
            &[&org, &invitation, &request_id],
        )
        .await
        .map_err(sql_error)?
        .try_get::<_, Option<bool>>(0)
        .map_err(sql_error)?
        .ok_or(FailureCode::NotFound)?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            organization = org,
            principal,
            invitation,
            request_id,
            "organization invitation revoked"
        );
        Ok(())
    }

    async fn accept_organization_invitation(
        &self,
        actor: &AccountActor,
        token: &str,
        request_id: &str,
    ) -> Result<Organization> {
        let email = actor
            .email()
            .and_then(normalized_email)
            .ok_or(FailureCode::Forbidden)?;
        let mut secret = [0; 32];
        hex::decode_to_slice(token, &mut secret).map_err(|_| FailureCode::NotFound)?;
        let hash = Sha256::digest(secret);
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = account(&tx, actor).await?;
        let id = tx
            .query_opt(
                "SELECT * FROM public.accept_organization_invitation($1,$2,$3)",
                &[&&hash[..], &email, &request_id],
            )
            .await
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?
            .try_get(0)
            .map_err(sql_error)?;
        let org = require_organization(&tx, id).await?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            organization = id,
            principal,
            request_id,
            "organization invitation accepted"
        );
        Ok(org)
    }
}
