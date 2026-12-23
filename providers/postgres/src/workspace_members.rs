use crate::pool_error;
use crate::sql_error;
use sha2::{Digest, Sha256};
use spitzli_storage::pagination::PageRequest;
pub(super) use spitzli_storage::workspace_members::*;
use wire::cloud::FailureCode;

use super::{PostgresStore, snowflake, workspace_roles::RoleAssignment};
use crate::{
    domain::{Error, Result},
    identity::AccountActor,
};

const ACCOUNT_ACTION: &str = "account.workspaces";

pub(super) async fn require_workspace_owner(
    tx: &deadpool_postgres::Transaction<'_>,
    workspace: i64,
) -> Result<()> {
    let owned: bool = tx
        .query_one("SELECT public.workspace_is_owner($1)", &[&workspace])
        .await
        .map_err(sql_error)?
        .try_get(0)
        .map_err(sql_error)?;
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

#[async_trait::async_trait]
impl WorkspaceMemberStore for PostgresStore {
    async fn invite_workspace_member(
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
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        // Take the workspace lock before the shared Maylily clock.
        let owned: bool = tx
            .query_one("SELECT public.lock_owned_workspace($1)", &[&workspace])
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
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
            .await
            .map_err(sql_error)?
            .try_get::<_, Option<i64>>(0)
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        if expires_at == 0 {
            return Err(FailureCode::StaleGeneration.into());
        }
        tx.commit().await.map_err(sql_error)?;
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

    async fn accept_workspace_invitation(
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
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let row = tx
            .query_opt(
                "SELECT * FROM public.accept_workspace_invitation($1,$2,$3)",
                &[&&digest[..], &email, &request_id],
            )
            .await
            .map_err(sql_error)?;
        let Some(row) = row else {
            tracing::info!(actor, request_id, "workspace invitation denied");
            return Err(FailureCode::NotFound.into());
        };
        let workspace: i64 = row.try_get(0).map_err(sql_error)?;
        let result = JoinedWorkspace {
            workspace: workspace.to_string(),
            principal: row.try_get::<_, i64>(1).map_err(sql_error)?.to_string(),
            role: row.try_get(2).map_err(sql_error)?,
        };
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            workspace,
            actor,
            request_id,
            "workspace invitation accepted"
        );
        Ok(result)
    }

    async fn list_workspace_members(
        &self,
        account: &AccountActor,
        workspace: i64,
        page: PageRequest,
    ) -> Result<MemberPage> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        require_workspace_owner(&tx, workspace).await?;
        let rows = tx.query(
            "SELECT principal,email,COALESCE(role,custom_role::text) FROM workspace_memberships
             WHERE workspace=$1 AND principal>$2 AND revoked_at IS NULL ORDER BY principal LIMIT $3",
            &[&workspace, &page.after, &page.fetch_limit()],
        ).await.map_err(sql_error)?;
        let items = rows
            .iter()
            .take(page.size())
            .map(|row| {
                Ok(Member {
                    principal: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
                    email: row.try_get(1).map_err(sql_error)?,
                    role: row.try_get(2).map_err(sql_error)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let next_cursor = if rows.len() > page.size() {
            items.last().map(|member| member.principal.clone())
        } else {
            None
        };
        Ok(MemberPage { items, next_cursor })
    }

    async fn revoke_workspace_member(
        &self,
        account: &AccountActor,
        workspace: i64,
        principal: i64,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let changed = tx
            .query_one(
                "SELECT public.revoke_workspace_member($1,$2,$3)",
                &[&workspace, &principal, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get::<_, Option<i32>>(0)
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        if changed == -2 {
            return Err(last_owner_error());
        }
        tx.commit().await.map_err(sql_error)?;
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
