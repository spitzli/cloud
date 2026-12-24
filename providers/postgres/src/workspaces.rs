use crate::cached::Cached as _;
use crate::pool_error;
use crate::sql_error;
use spitzli_storage::pagination::PageRequest;
pub(super) use spitzli_storage::workspaces::*;
use wire::cloud::FailureCode;

use super::{PostgresStore, lock_identity_writes, snowflake};
use crate::{domain::Result, identity::AccountActor};

const ACCOUNT_ACTION: &str = "account.workspaces";

fn workspace(row: &tokio_postgres::Row) -> Result<Workspace> {
    Ok(Workspace {
        id: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
        personal: row.try_get(1).map_err(sql_error)?,
        name: row.try_get(2).map_err(sql_error)?,
        organization_id: row
            .try_get::<_, Option<i64>>(3)
            .map_err(sql_error)?
            .map(|id| id.to_string()),
    })
}

async fn bind_account_catalog(
    tx: &deadpool_postgres::Transaction<'_>,
    account: &AccountActor,
) -> Result<()> {
    let principal = PostgresStore::bind_actor(tx, account.actor(), ACCOUNT_ACTION, None)
        .await?
        .ok_or(FailureCode::Forbidden)?;
    tx.query_opt_cached(
        "SELECT id FROM principals WHERE id=$1 AND kind='user'",
        &[&principal],
    )
    .await
    .map_err(sql_error)?
    .ok_or(FailureCode::Forbidden)?;
    tx.query_one_cached("SELECT set_config('cloud.account_listing','1',true)", &[])
        .await
        .map_err(sql_error)?;
    Ok(())
}

#[async_trait::async_trait]
impl WorkspaceStore for PostgresStore {
    async fn ensure_personal_workspace(
        &self,
        account: &AccountActor,
        request_id: &str,
    ) -> Result<PersonalWorkspace> {
        if self.organization_only {
            return Err(FailureCode::NotFound.into());
        }
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        if let Some(principal) =
            Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None).await?
            && let Some(row) = tx
                .query_opt_cached(
                    "SELECT workspace, default_project FROM personal_workspaces WHERE principal=$1",
                    &[&principal],
                )
                .await
                .map_err(sql_error)?
        {
            return Ok(PersonalWorkspace {
                workspace: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
                project: row.try_get::<_, i64>(1).map_err(sql_error)?.to_string(),
            });
        }

        lock_identity_writes(&tx).await?;
        account.actor().require_active()?;
        let [principal, workspace, project] = snowflake::reserve(&tx).await?;
        let row = tx.query_opt(
            "SELECT workspace_id, project_id, created FROM public.ensure_personal_workspace($1,$2,$3,$4)",
            &[&principal, &workspace, &project, &request_id],
        ).await.map_err(sql_error)?.ok_or(FailureCode::Forbidden)?;
        let result = PersonalWorkspace {
            workspace: row
                .try_get::<_, i64>("workspace_id")
                .map_err(sql_error)?
                .to_string(),
            project: row
                .try_get::<_, i64>("project_id")
                .map_err(sql_error)?
                .to_string(),
        };
        let created: bool = row.try_get("created").map_err(sql_error)?;
        tx.commit().await.map_err(sql_error)?;
        if created {
            tracing::info!(
                request_id,
                workspace = result.workspace,
                project = result.project,
                "personal workspace provisioned"
            );
        }
        Ok(result)
    }

    async fn list_account_workspaces(
        &self,
        account: &AccountActor,
        page: PageRequest,
    ) -> Result<AccountPage<Workspace>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        bind_account_catalog(&tx, account).await?;
        let rows = tx
            .query_cached(
                "SELECT w.id, (p.workspace IS NOT NULL OR ownership.account IS NOT NULL) AS personal,
                        ownership.name, ownership.organization FROM organizations w
             LEFT JOIN personal_workspaces p ON p.workspace=w.id
             LEFT JOIN workspace_ownership ownership ON ownership.workspace=w.id
             WHERE w.id>$1 ORDER BY w.id LIMIT $2",
                &[&page.after, &page.fetch_limit()],
            )
            .await.map_err(sql_error)?;
        let items = rows.iter().map(workspace).collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(page, items, |workspace| &workspace.id))
    }

    async fn account_workspace(&self, account: &AccountActor, id: i64) -> Result<Workspace> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        bind_account_catalog(&tx, account).await?;
        let row = tx
            .query_opt_cached(
                "SELECT w.id, (p.workspace IS NOT NULL OR ownership.account IS NOT NULL),
                    ownership.name, ownership.organization FROM organizations w
             LEFT JOIN personal_workspaces p ON p.workspace=w.id
             LEFT JOIN workspace_ownership ownership ON ownership.workspace=w.id WHERE w.id=$1",
                &[&id],
            )
            .await
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        workspace(&row)
    }

    async fn list_workspace_projects(
        &self,
        account: &AccountActor,
        workspace: i64,
        page: PageRequest,
    ) -> Result<AccountPage<WorkspaceProject>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        bind_account_catalog(&tx, account).await?;
        // A left join keeps the visibility check and the page in one snapshot.
        let rows = tx
            .query_cached(
                "SELECT p.id,p.name,p.icon FROM organizations w LEFT JOIN LATERAL (
                SELECT id,name,icon FROM projects WHERE organization=w.id AND id>$2 ORDER BY id LIMIT $3
             ) p ON true WHERE w.id=$1 ORDER BY p.id",
                &[&workspace, &page.after, &page.fetch_limit()],
            )
            .await.map_err(sql_error)?;
        if rows.is_empty() {
            return Err(FailureCode::NotFound.into());
        }
        let mut items = Vec::new();
        for row in rows {
            let Some(id) = row.try_get::<_, Option<i64>>(0).map_err(sql_error)? else {
                continue;
            };
            items.push(WorkspaceProject {
                id: id.to_string(),
                name: row.try_get(1).map_err(sql_error)?,
                icon: row.try_get(2).map_err(sql_error)?,
            });
        }
        Ok(AccountPage::new(page, items, |project| &project.id))
    }

    async fn create_workspace_project(
        &self,
        account: &AccountActor,
        workspace: i64,
        name: &str,
        request_id: &str,
    ) -> Result<WorkspaceProject> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
            return Err(crate::domain::Error::invalid("name"));
        }
        let project = snowflake::next_detached(&self.pool).await?;
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        tx.query_one(
            "SELECT public.create_workspace_project($1,$2,$3,$4)",
            &[&workspace, &project, &name, &request_id],
        )
        .await
        .map_err(sql_error)?
        .try_get::<_, Option<i64>>(0)
        .map_err(sql_error)?
        .ok_or(FailureCode::NotFound)?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(workspace, project, principal, request_id, "project created");
        Ok(WorkspaceProject {
            id: project.to_string(),
            name: Some(name.to_owned()),
            icon: "grid".to_owned(),
        })
    }
}
