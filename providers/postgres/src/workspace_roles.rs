use crate::pool_error;
use crate::sql_error;
use spitzli_storage::pagination::PageRequest;
pub(super) use spitzli_storage::workspace_roles::*;
use tokio_postgres::GenericClient;
use wire::cloud::FailureCode;

use super::{
    PostgresStore, snowflake,
    workspace_members::{last_owner_error, require_workspace_owner},
};
use crate::{
    domain::{Error, Result},
    identity::AccountActor,
};

const ACCOUNT_ACTION: &str = "account.workspaces";

pub(super) async fn verify_iam_catalog(db: &impl GenericClient) -> anyhow::Result<()> {
    let matches: bool = db.query_one(
        "SELECT $1::text::jsonb = jsonb_build_object(
            'permissions', (SELECT jsonb_agg(jsonb_build_object('id',id,'kind',kind) ORDER BY position)
                FROM public.iam_permissions),
            'roles', (SELECT jsonb_agg(jsonb_build_object(
                'id',r.id,'title',r.title,'scope',r.scope,
                'permissions', (SELECT jsonb_agg(p.permission ORDER BY p.position)
                    FROM public.iam_role_permissions p WHERE p.role=r.id))
                ORDER BY r.position) FROM public.iam_roles r))",
        &[&iam::CATALOG_JSON],
    ).await?.try_get(0)?;
    anyhow::ensure!(
        matches,
        "IAM database catalog does not match this Core release"
    );
    Ok(())
}

fn effective_revision(result: Option<i32>) -> Result<i32> {
    match result {
        None => Err(FailureCode::NotFound.into()),
        Some(0) => Err(FailureCode::StaleGeneration.into()),
        Some(-1) => Err(FailureCode::IdempotencyConflict.into()),
        Some(-2) => Err(last_owner_error()),
        Some(revision) => Ok(revision),
    }
}

#[async_trait::async_trait]
impl WorkspaceRoleStore for PostgresStore {
    async fn list_workspace_roles(
        &self,
        account: &AccountActor,
        workspace: i64,
        page: PageRequest,
    ) -> Result<RoleCatalog> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        require_workspace_owner(&tx, workspace).await?;
        let rows = tx
            .query(
                "SELECT id,name,permissions,revision,disabled_at IS NOT NULL FROM workspace_roles
             WHERE workspace=$1 AND id>$2 ORDER BY id LIMIT $3",
                &[&workspace, &page.after, &page.fetch_limit()],
            )
            .await
            .map_err(sql_error)?;
        let custom = rows
            .iter()
            .take(page.size())
            .map(|row| {
                Ok(WorkspaceRole {
                    id: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
                    name: row.try_get(1).map_err(sql_error)?,
                    permissions: row.try_get(2).map_err(sql_error)?,
                    revision: Some(row.try_get(3).map_err(sql_error)?),
                    disabled: row.try_get(4).map_err(sql_error)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let predefined = tx
            .query(
                "SELECT r.id,r.title,array_agg(p.permission ORDER BY p.position)
                 FROM public.iam_roles r JOIN public.iam_role_permissions p ON p.role=r.id
                 WHERE r.scope='workspace' GROUP BY r.id ORDER BY r.position",
                &[],
            )
            .await
            .map_err(sql_error)?
            .into_iter()
            .map(|row| {
                Ok(WorkspaceRole {
                    id: row.try_get(0).map_err(sql_error)?,
                    name: row.try_get(1).map_err(sql_error)?,
                    permissions: row.try_get(2).map_err(sql_error)?,
                    revision: None,
                    disabled: false,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let available_permissions = tx
            .query(
                "SELECT id FROM public.iam_permissions WHERE kind='workspace' ORDER BY position",
                &[],
            )
            .await
            .map_err(sql_error)?
            .into_iter()
            .map(|row| row.try_get(0).map_err(sql_error))
            .collect::<Result<Vec<_>>>()?;
        let next_cursor = if rows.len() > page.size() {
            custom.last().map(|role| role.id.clone())
        } else {
            None
        };
        Ok(RoleCatalog {
            predefined,
            custom,
            available_permissions,
            next_cursor,
        })
    }

    async fn create_workspace_role(
        &self,
        account: &AccountActor,
        workspace: i64,
        role: RoleDefinition,
        request_id: &str,
    ) -> Result<WorkspaceRole> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let owned: bool = tx
            .query_one("SELECT public.lock_owned_workspace($1)", &[&workspace])
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        if !owned {
            return Err(FailureCode::NotFound.into());
        }
        let id = snowflake::next(&tx).await?;
        let result = tx
            .query_one(
                "SELECT public.create_workspace_role($1,$2,$3,$4,$5)",
                &[&workspace, &id, &role.name, &role.permissions, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        let revision = effective_revision(result)?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            workspace,
            role = id,
            actor,
            request_id,
            "workspace role created"
        );
        Ok(WorkspaceRole {
            id: id.to_string(),
            name: role.name,
            permissions: role.permissions,
            revision: Some(revision),
            disabled: false,
        })
    }

    async fn change_workspace_role(
        &self,
        account: &AccountActor,
        workspace: i64,
        id: i64,
        expected: i32,
        role: Option<RoleDefinition>,
        request_id: &str,
    ) -> Result<i32> {
        if expected < 1 {
            return Err(Error::invalid("expectedRevision"));
        }
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let name = role.as_ref().map(|role| role.name.as_str());
        let permissions = role.as_ref().map(|role| role.permissions.as_slice());
        let result = tx
            .query_one(
                "SELECT public.change_workspace_role($1,$2,$3,$4,$5,$6)",
                &[&workspace, &id, &expected, &name, &permissions, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        let revision = effective_revision(result)?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            workspace,
            role = id,
            actor,
            request_id,
            revision,
            disabled = role.is_none(),
            "workspace role changed"
        );
        Ok(revision)
    }

    async fn change_workspace_member_role(
        &self,
        account: &AccountActor,
        workspace: i64,
        member: i64,
        role: RoleAssignment,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let result = tx
            .query_one(
                "SELECT public.change_workspace_member_role($1,$2,$3,$4,$5,$6)",
                &[
                    &workspace,
                    &member,
                    &role.predefined,
                    &role.custom,
                    &role.revision,
                    &request_id,
                ],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        effective_revision(result)?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            workspace,
            member,
            actor,
            request_id,
            "workspace member role changed"
        );
        Ok(())
    }
}
