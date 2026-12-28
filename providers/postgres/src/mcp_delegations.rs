use crate::pool_error;
use crate::sql_error;
pub(super) use spitzli_storage::mcp_delegations::*;
use spitzli_storage::pagination::PageRequest;
use wire::cloud::FailureCode;

use super::{PostgresStore, snowflake};
use crate::{
    domain::{Project, Result},
    identity::{AccountActor, Actor},
};

pub(super) async fn check_delegation(
    tx: &deadpool_postgres::Transaction<'_>,
    actor: &Actor,
    action: &str,
    project: Option<&Project>,
) -> Result<()> {
    let Some(hash) = &actor.mcp_token_hash else {
        return Ok(());
    };
    let project = project.map(|project| project.0);
    tx.query_opt(
        &tx.prepare_cached(
            "SELECT 1 FROM mcp_delegations d
            JOIN mcp_delegation_permissions p ON p.delegation=d.id
            WHERE d.token_hash=$1 AND d.issuer=$2 AND d.subject=$3
              AND d.revoked_at IS NULL AND d.expires_at>clock_timestamp()
              AND p.action=$4 AND p.revoked_at IS NULL
              AND ($5::bigint IS NULL OR p.project=$5) LIMIT 1 FOR SHARE OF d",
        )
        .await
        .map_err(sql_error)?,
        &[&&hash[..], &actor.issuer, &actor.subject, &action, &project],
    )
    .await
    .map_err(sql_error)?
    .ok_or(FailureCode::Forbidden)?;
    Ok(())
}

#[async_trait::async_trait]
impl DelegationStore for PostgresStore {
    async fn delegation_projects(
        &self,
        actor: &Actor,
        after: i64,
    ) -> Result<DelegationProjectPage> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, actor, READ, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        tx.query_one("SELECT set_config('cloud.account_listing','1',true)", &[])
            .await
            .map_err(sql_error)?;
        let rows = tx
            .query(
                "SELECT p.id,p.name,p.icon,w.default_project IS NOT NULL FROM projects p
                 LEFT JOIN personal_workspaces w ON w.default_project=p.id
                 WHERE p.id>$1 ORDER BY p.id LIMIT 51",
                &[&after],
            )
            .await
            .map_err(sql_error)?;
        let items = rows
            .iter()
            .take(50)
            .map(|row| {
                Ok(DelegationProject {
                    id: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
                    name: row.try_get(1).map_err(sql_error)?,
                    icon: row.try_get(2).map_err(sql_error)?,
                    personal: row.try_get(3).map_err(sql_error)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let next_cursor = (rows.len() > 50)
            .then(|| items.last().map(|project| project.id.clone()))
            .flatten();
        Ok(DelegationProjectPage { items, next_cursor })
    }

    async fn register_delegation(
        &self,
        actor: &Actor,
        client: &str,
        auth_request: &str,
        code_hash: &[u8],
        projects: &[i64],
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = Self::bind_actor(&tx, actor, READ, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        for id in projects {
            let project = Project(*id);
            Self::bind_actor(&tx, actor, READ, Some(&project))
                .await?
                .ok_or(FailureCode::Forbidden)?;
            tx.query_opt("SELECT id FROM projects WHERE id=$1 FOR SHARE", &[id])
                .await
                .map_err(sql_error)?
                .ok_or(FailureCode::Forbidden)?;
            self.authorize(&tx, principal, &project, READ).await?;
        }
        let id = snowflake::next(&tx).await?;
        tx.execute(
            "INSERT INTO mcp_delegations
                (id,principal,issuer,subject,client_id,auth_request,code_hash,expires_at,created_request_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+interval '15 minutes',$8)",
            &[&id, &principal, &actor.issuer, &actor.subject, &client, &auth_request, &code_hash, &request_id],
        ).await.map_err(sql_error)?;
        tx.execute(
            "INSERT INTO mcp_delegation_permissions (delegation,project,action)
             SELECT $1,id,'apps.read' FROM unnest($2::bigint[]) AS id",
            &[&id, &projects],
        )
        .await
        .map_err(sql_error)?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            delegation_id = id,
            request_id,
            principal,
            client,
            "MCP delegation registered"
        );
        Ok(())
    }

    async fn activate_delegation(
        &self,
        mut actor: Actor,
        client: &str,
        code_hash: &[u8],
        request_id: &str,
    ) -> Result<i64> {
        let hash = actor.mcp_token_hash.take().ok_or(FailureCode::Forbidden)?;
        if !actor
            .scopes
            .as_deref()
            .is_some_and(|scopes| scopes.len() == 1 && scopes[0] == READ)
        {
            return Err(FailureCode::Forbidden.into());
        }
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = Self::bind_actor(&tx, &actor, READ, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let row = tx
            .query_opt(
                "UPDATE mcp_delegations SET token_hash=$1, activated_request_id=$2
             WHERE code_hash=$3 AND issuer=$4 AND subject=$5 AND client_id=$6
               AND token_hash IS NULL AND revoked_at IS NULL AND expires_at>clock_timestamp()
               AND EXISTS (SELECT 1 FROM mcp_delegation_permissions p
                           WHERE p.delegation=mcp_delegations.id AND p.revoked_at IS NULL)
             RETURNING id, floor(extract(epoch FROM expires_at-clock_timestamp()))::bigint",
                &[
                    &&hash[..],
                    &request_id,
                    &code_hash,
                    &actor.issuer,
                    &actor.subject,
                    &client,
                ],
            )
            .await
            .map_err(sql_error)?
            .ok_or(FailureCode::Forbidden)?;
        let id: i64 = row.try_get(0).map_err(sql_error)?;
        let expires_in: i64 = row.try_get(1).map_err(sql_error)?;
        if expires_in < 1 {
            return Err(FailureCode::Forbidden.into());
        }
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            delegation_id = id,
            request_id,
            principal,
            client,
            "MCP delegation activated"
        );
        Ok(expires_in)
    }

    async fn account_delegations(
        &self,
        actor: &AccountActor,
        page: PageRequest,
    ) -> Result<spitzli_storage::workspaces::AccountPage<Delegation>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, actor.actor(), "account.workspaces", None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let rows = tx.query(
            "SELECT d.id,d.client_id,extract(epoch from d.expires_at)::bigint,d.revoked_at IS NOT NULL,
               d.revoked_at IS NULL AND d.expires_at>clock_timestamp() AND d.token_hash IS NOT NULL
                 AND EXISTS (SELECT 1 FROM mcp_delegation_permissions p WHERE p.delegation=d.id AND p.revoked_at IS NULL),
               ARRAY(SELECT project FROM mcp_delegation_permissions WHERE delegation=d.id AND revoked_at IS NULL ORDER BY project)
             FROM mcp_delegations d WHERE id>$1 ORDER BY id LIMIT $2", &[&page.after, &page.fetch_limit()],
        ).await.map_err(sql_error)?;
        let items = rows
            .iter()
            .map(|row| {
                Ok(Delegation {
                    id: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
                    client_id: row.try_get(1).map_err(sql_error)?,
                    expires_at: row.try_get(2).map_err(sql_error)?,
                    revoked: row.try_get(3).map_err(sql_error)?,
                    active: row.try_get(4).map_err(sql_error)?,
                    project_ids: row
                        .try_get::<_, Vec<i64>>(5)
                        .map_err(sql_error)?
                        .into_iter()
                        .map(|id| id.to_string())
                        .collect(),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(spitzli_storage::workspaces::AccountPage::new(
            page,
            items,
            |item| &item.id,
        ))
    }

    async fn revoke_delegation(
        &self,
        actor: &AccountActor,
        id: i64,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = Self::bind_actor(&tx, actor.actor(), "account.workspaces", None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let changed = tx
            .execute(
                "UPDATE mcp_delegations SET revoked_at=clock_timestamp(), revoked_request_id=$2
             WHERE id=$1 AND revoked_at IS NULL",
                &[&id, &request_id],
            )
            .await
            .map_err(sql_error)?;
        tx.commit().await.map_err(sql_error)?;
        if changed != 0 {
            tracing::info!(
                delegation_id = id,
                request_id,
                principal,
                "MCP delegation revoked"
            );
        }
        Ok(())
    }
}
