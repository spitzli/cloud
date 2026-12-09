use deadpool_postgres::Transaction;
use serde::Serialize;
use sha2::{Digest, Sha256};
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

#[derive(Serialize)]
pub(crate) struct Organization {
    id: String,
    name: String,
    slug: String,
    role: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OwnedWorkspace {
    id: String,
    name: String,
    personal: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    organization_id: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct OrganizationMember {
    principal: String,
    email: Option<String>,
    role: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrganizationInvitation {
    id: String,
    email: String,
    role: String,
    expires_at: i64,
    status: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IssuedInvitation {
    id: String,
    token: String,
    expires_at: i64,
}

fn organization(row: &Row) -> Result<Organization> {
    Ok(Organization {
        id: row.try_get::<_, i64>(0)?.to_string(),
        name: row.try_get(1)?,
        slug: row.try_get(2)?,
        role: row.try_get(3)?,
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
    .await?
    .ok_or(FailureCode::Forbidden)?;
    Ok(id)
}

async fn require_organization(tx: &Transaction<'_>, id: i64) -> Result<Organization> {
    organization(
        &tx.query_opt(
            "SELECT * FROM public.list_cloud_organizations($1,0)",
            &[&id],
        )
        .await?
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

impl PostgresStore {
    pub(crate) async fn organizations(
        &self,
        actor: &AccountActor,
        after: i64,
    ) -> Result<AccountPage<Organization>> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        account(&tx, actor).await?;
        let rows = tx
            .query(
                "SELECT * FROM public.list_cloud_organizations(NULL,$1)",
                &[&after],
            )
            .await?;
        let items = rows.iter().map(organization).collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(items, |item| &item.id))
    }

    pub(crate) async fn organization(&self, actor: &AccountActor, id: i64) -> Result<Organization> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        account(&tx, actor).await?;
        require_organization(&tx, id).await
    }

    pub(crate) async fn create_organization(
        &self,
        actor: &AccountActor,
        org_name: &str,
        org_slug: &str,
        request_id: &str,
    ) -> Result<Organization> {
        let name = name(org_name)?;
        let slug = slug(org_slug)?;
        let id = snowflake::next_detached(&self.pool).await?;
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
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
            .await?
            .try_get(0)?;
        mutation(status, "slug")?;
        let org = require_organization(&tx, id).await?;
        tx.commit().await?;
        tracing::info!(
            organization = id,
            principal,
            request_id,
            "organization created"
        );
        Ok(org)
    }

    pub(crate) async fn update_organization(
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
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let principal = account(&tx, actor).await?;
        let status = tx
            .query_one(
                "SELECT public.update_cloud_organization($1,$2,$3,$4)",
                &[&id, &name, &slug, &request_id],
            )
            .await?
            .try_get(0)?;
        mutation(status, "slug")?;
        let org = require_organization(&tx, id).await?;
        tx.commit().await?;
        tracing::info!(
            organization = id,
            principal,
            request_id,
            "organization updated"
        );
        Ok(org)
    }

    pub(crate) async fn archive_organization(
        &self,
        actor: &AccountActor,
        id: i64,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let principal = account(&tx, actor).await?;
        let status = tx
            .query_one(
                "SELECT public.archive_cloud_organization($1,$2)",
                &[&id, &request_id],
            )
            .await?
            .try_get(0)?;
        mutation(status, "workspaces")?;
        tx.commit().await?;
        tracing::info!(
            organization = id,
            principal,
            request_id,
            "organization archived"
        );
        Ok(())
    }

    pub(crate) async fn create_owned_workspace(
        &self,
        actor: &AccountActor,
        organization: Option<i64>,
        workspace_name: &str,
        request_id: &str,
    ) -> Result<OwnedWorkspace> {
        let name = name(workspace_name)?;
        let id = snowflake::next_detached(&self.pool).await?;
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let principal = account(&tx, actor).await?;
        tx.query_one(
            "SELECT public.create_owned_workspace($1,$2,$3,$4)",
            &[&organization, &id, &name, &request_id],
        )
        .await?
        .try_get::<_, Option<i64>>(0)?
        .ok_or(FailureCode::NotFound)?;
        tx.commit().await?;
        tracing::info!(
            organization,
            workspace = id,
            principal,
            request_id,
            "workspace created"
        );
        Ok(workspace(id, name.to_owned(), organization))
    }

    pub(crate) async fn organization_workspaces(
        &self,
        actor: &AccountActor,
        id: i64,
        after: i64,
    ) -> Result<AccountPage<OwnedWorkspace>> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        account(&tx, actor).await?;
        require_organization(&tx, id).await?;
        let rows = tx
            .query(
                "SELECT * FROM public.list_organization_workspaces($1,$2)",
                &[&id, &after],
            )
            .await?;
        let items = rows
            .iter()
            .map(|row| Ok(workspace(row.try_get(0)?, row.try_get(1)?, Some(id))))
            .collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(items, |item| &item.id))
    }

    pub(crate) async fn organization_members(
        &self,
        actor: &AccountActor,
        id: i64,
        after: i64,
    ) -> Result<AccountPage<OrganizationMember>> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        account(&tx, actor).await?;
        require_organization(&tx, id).await?;
        let rows = tx
            .query(
                "SELECT * FROM public.list_organization_members($1,$2)",
                &[&id, &after],
            )
            .await?;
        let items = rows
            .iter()
            .map(|row| {
                Ok(OrganizationMember {
                    principal: row.try_get::<_, i64>(0)?.to_string(),
                    email: row.try_get(1)?,
                    role: row.try_get(2)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(items, |item| &item.principal))
    }

    pub(crate) async fn change_organization_member(
        &self,
        actor: &AccountActor,
        id: i64,
        member: i64,
        new_role: Option<&str>,
        request_id: &str,
    ) -> Result<()> {
        let new_role = new_role.map(role).transpose()?;
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let principal = account(&tx, actor).await?;
        let status = tx
            .query_one(
                "SELECT public.change_organization_member($1,$2,$3,$4)",
                &[&id, &member, &new_role, &request_id],
            )
            .await?
            .try_get(0)?;
        mutation(status, "lastOwner")?;
        tx.commit().await?;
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

    pub(crate) async fn organization_invitations(
        &self,
        actor: &AccountActor,
        id: i64,
        after: i64,
    ) -> Result<AccountPage<OrganizationInvitation>> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        account(&tx, actor).await?;
        let org = require_organization(&tx, id).await?;
        if org.role == "member" {
            return Err(FailureCode::NotFound.into());
        }
        let rows = tx
            .query(
                "SELECT * FROM public.list_organization_invitations($1,$2)",
                &[&id, &after],
            )
            .await?;
        let items = rows
            .iter()
            .map(|row| {
                Ok(OrganizationInvitation {
                    id: row.try_get::<_, i64>(0)?.to_string(),
                    email: row.try_get(1)?,
                    role: row.try_get(2)?,
                    expires_at: row.try_get(3)?,
                    status: row.try_get(4)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(items, |item| &item.id))
    }

    pub(crate) async fn invite_organization_member(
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
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let principal = account(&tx, actor).await?;
        let expires_at = tx
            .query_one(
                "SELECT public.invite_organization_member($1,$2,$3,$4,$5,$6)",
                &[&org, &id, &&hash[..], &email, &role, &request_id],
            )
            .await?
            .try_get::<_, Option<i64>>(0)?
            .ok_or(FailureCode::NotFound)?;
        if expires_at == 0 {
            return Err(Error {
                code: FailureCode::Busy,
                field: Some("email"),
            });
        }
        tx.commit().await?;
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

    pub(crate) async fn revoke_organization_invitation(
        &self,
        actor: &AccountActor,
        org: i64,
        invitation: i64,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let principal = account(&tx, actor).await?;
        tx.query_one(
            "SELECT public.revoke_organization_invitation($1,$2,$3)",
            &[&org, &invitation, &request_id],
        )
        .await?
        .try_get::<_, Option<bool>>(0)?
        .ok_or(FailureCode::NotFound)?;
        tx.commit().await?;
        tracing::info!(
            organization = org,
            principal,
            invitation,
            request_id,
            "organization invitation revoked"
        );
        Ok(())
    }

    pub(crate) async fn accept_organization_invitation(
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
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let principal = account(&tx, actor).await?;
        let id = tx
            .query_opt(
                "SELECT * FROM public.accept_organization_invitation($1,$2,$3)",
                &[&&hash[..], &email, &request_id],
            )
            .await?
            .ok_or(FailureCode::NotFound)?
            .try_get(0)?;
        let org = require_organization(&tx, id).await?;
        tx.commit().await?;
        tracing::info!(
            organization = id,
            principal,
            request_id,
            "organization invitation accepted"
        );
        Ok(org)
    }
}
