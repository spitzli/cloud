use serde::Serialize;
use sha2::{Digest, Sha256};
use wire::cloud::FailureCode;

use super::{PostgresStore, snowflake, workspace_roles::RoleAssignment};
use crate::{
    domain::{Error, Result},
    identity::AccountActor,
};

const ACCOUNT_ACTION: &str = "account.workspaces";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Invitation {
    id: String,
    token: String,
    expires_at: i64,
}

#[derive(Serialize)]
pub(crate) struct Member {
    principal: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    role: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemberPage {
    items: Vec<Member>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct JoinedWorkspace {
    workspace: String,
    principal: String,
    role: String,
}

impl PostgresStore {
    pub(crate) async fn invite_workspace_member(
        &self,
        account: &AccountActor,
        workspace: i64,
        email: &str,
        role: RoleAssignment,
        request_id: &str,
    ) -> Result<Invitation> {
        let email = normalized_email(email).ok_or_else(|| Error::invalid("email"))?;
        if role.predefined == Some("owner") {
            return Err(Error::invalid("role"));
        }
        let mut secret = [0; 32];
        getrandom::fill(&mut secret).map_err(|_| FailureCode::Unavailable)?;
        let token = hex::encode(secret);
        let digest = Sha256::digest(secret);
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        // Take the workspace lock before the shared Maylily clock.
        let owned: bool = tx
            .query_one("SELECT public.lock_owned_workspace($1)", &[&workspace])
            .await?
            .try_get(0)?;
        if !owned {
            return Err(FailureCode::NotFound.into());
        }
        if account.email().and_then(normalized_email).as_deref() == Some(email.as_str()) {
            return Err(Error::invalid("email"));
        }
        let id = snowflake::next(&tx).await?;
        let expires_at = tx
            .query_one(
                "SELECT public.invite_workspace_member($1,$2,$3,$4,$5,$6,$7,$8)",
                &[
                    &workspace,
                    &id,
                    &&digest[..],
                    &email,
                    &role.predefined,
                    &role.custom,
                    &role.revision,
                    &request_id,
                ],
            )
            .await?
            .try_get::<_, Option<i64>>(0)?
            .ok_or(FailureCode::NotFound)?;
        if expires_at == 0 {
            return Err(FailureCode::StaleGeneration.into());
        }
        tx.commit().await?;
        tracing::info!(
            workspace,
            invitation = id,
            actor,
            request_id,
            "workspace invitation created"
        );
        Ok(Invitation {
            id: id.to_string(),
            token,
            expires_at,
        })
    }

    pub(crate) async fn accept_workspace_invitation(
        &self,
        account: &AccountActor,
        token: &str,
        request_id: &str,
    ) -> Result<JoinedWorkspace> {
        let email = account
            .email()
            .and_then(normalized_email)
            .ok_or(FailureCode::Forbidden)?;
        let mut secret = [0; 32];
        hex::decode_to_slice(token, &mut secret).map_err(|_| FailureCode::NotFound)?;
        let digest = Sha256::digest(secret);
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let row = tx
            .query_opt(
                "SELECT * FROM public.accept_workspace_invitation($1,$2,$3)",
                &[&&digest[..], &email, &request_id],
            )
            .await?;
        let Some(row) = row else {
            tracing::info!(actor, request_id, "workspace invitation denied");
            return Err(FailureCode::NotFound.into());
        };
        let workspace: i64 = row.try_get(0)?;
        let result = JoinedWorkspace {
            workspace: workspace.to_string(),
            principal: row.try_get::<_, i64>(1)?.to_string(),
            role: row.try_get(2)?,
        };
        tx.commit().await?;
        tracing::info!(
            workspace,
            actor,
            request_id,
            "workspace invitation accepted"
        );
        Ok(result)
    }

    pub(crate) async fn list_workspace_members(
        &self,
        account: &AccountActor,
        workspace: i64,
        after: i64,
    ) -> Result<MemberPage> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        require_workspace_owner(&tx, workspace).await?;
        let rows = tx.query(
            "SELECT principal,email,COALESCE(role,custom_role::text) FROM workspace_memberships
             WHERE workspace=$1 AND principal>$2 AND revoked_at IS NULL ORDER BY principal LIMIT 51",
            &[&workspace, &after],
        ).await?;
        let items = rows
            .iter()
            .take(50)
            .map(|row| {
                Ok(Member {
                    principal: row.try_get::<_, i64>(0)?.to_string(),
                    email: row.try_get(1)?,
                    role: row.try_get(2)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let next_cursor = if rows.len() > 50 {
            items.last().map(|member| member.principal.clone())
        } else {
            None
        };
        Ok(MemberPage { items, next_cursor })
    }

    pub(crate) async fn revoke_workspace_member(
        &self,
        account: &AccountActor,
        workspace: i64,
        principal: i64,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let changed = tx
            .query_one(
                "SELECT public.revoke_workspace_member($1,$2,$3)",
                &[&workspace, &principal, &request_id],
            )
            .await?
            .try_get::<_, Option<i32>>(0)?
            .ok_or(FailureCode::NotFound)?;
        if changed == -2 {
            return Err(last_owner_error());
        }
        tx.commit().await?;
        if changed == 1 {
            tracing::info!(
                workspace,
                principal,
                actor,
                request_id,
                "workspace membership revoked"
            );
        }
        Ok(())
    }
}

pub(super) async fn require_workspace_owner(
    tx: &deadpool_postgres::Transaction<'_>,
    workspace: i64,
) -> Result<()> {
    let owned: bool = tx
        .query_one("SELECT public.workspace_is_owner($1)", &[&workspace])
        .await?
        .try_get(0)?;
    if !owned {
        return Err(FailureCode::NotFound.into());
    }
    Ok(())
}

pub(super) fn last_owner_error() -> Error {
    Error {
        code: FailureCode::Busy,
        field: Some("lastOwner"),
    }
}

pub(super) fn normalized_email(input: &str) -> Option<String> {
    let input = input.trim();
    let (local, domain) = input.split_once('@')?;
    if input.len() > 254
        || !input.bytes().all(|byte| byte.is_ascii_graphic())
        || !(1..=64).contains(&local.len())
        || domain.is_empty()
        || domain.contains('@')
    {
        return None;
    }
    Some(format!("{local}@{}", domain.to_ascii_lowercase()))
}
