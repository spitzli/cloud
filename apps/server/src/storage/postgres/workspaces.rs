use serde::Serialize;
use wire::cloud::FailureCode;

use super::{PostgresStore, lock_identity_writes, snowflake};
use crate::{domain::Result, identity::AccountActor};

const ACCOUNT_ACTION: &str = "account.workspaces";
const PAGE_LIMIT: usize = 50;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersonalWorkspace {
    workspace: String,
    project: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Workspace {
    id: String,
    personal: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    organization_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceProject {
    id: String,
    name: Option<String>,
    icon: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountPage<T> {
    items: Vec<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}

impl<T> AccountPage<T> {
    pub(super) fn new(mut items: Vec<T>, id: impl FnOnce(&T) -> &String) -> Self {
        let next_cursor = if items.len() > PAGE_LIMIT {
            items.truncate(PAGE_LIMIT);
            items.last().map(id).cloned()
        } else {
            None
        };
        Self { items, next_cursor }
    }
}

fn workspace(row: &tokio_postgres::Row) -> Result<Workspace> {
    Ok(Workspace {
        id: row.try_get::<_, i64>(0)?.to_string(),
        personal: row.try_get(1)?,
        name: row.try_get(2)?,
        organization_id: row.try_get::<_, Option<i64>>(3)?.map(|id| id.to_string()),
    })
}

impl PostgresStore {
    pub(crate) async fn ensure_personal_workspace(
        &self,
        account: &AccountActor,
        request_id: &str,
    ) -> Result<PersonalWorkspace> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        if let Some(principal) =
            Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None).await?
            && let Some(row) = tx
                .query_opt(
                    "SELECT workspace, default_project FROM personal_workspaces WHERE principal=$1",
                    &[&principal],
                )
                .await?
        {
            return Ok(PersonalWorkspace {
                workspace: row.try_get::<_, i64>(0)?.to_string(),
                project: row.try_get::<_, i64>(1)?.to_string(),
            });
        }

        lock_identity_writes(&tx).await?;
        account.actor().require_active()?;
        let [principal, workspace, project] = snowflake::reserve(&tx).await?;
        let row = tx.query_opt(
            "SELECT workspace_id, project_id, created FROM public.ensure_personal_workspace($1,$2,$3,$4)",
            &[&principal, &workspace, &project, &request_id],
        ).await?.ok_or(FailureCode::Forbidden)?;
        let result = PersonalWorkspace {
            workspace: row.try_get::<_, i64>("workspace_id")?.to_string(),
            project: row.try_get::<_, i64>("project_id")?.to_string(),
        };
        let created: bool = row.try_get("created")?;
        tx.commit().await?;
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

    pub(crate) async fn list_account_workspaces(
        &self,
        account: &AccountActor,
        after: i64,
    ) -> Result<AccountPage<Workspace>> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        bind_account_catalog(&tx, account).await?;
        let rows = tx
            .query(
                "SELECT w.id, (p.workspace IS NOT NULL OR ownership.account IS NOT NULL) AS personal,
                        ownership.name, ownership.organization FROM organizations w
             LEFT JOIN personal_workspaces p ON p.workspace=w.id
             LEFT JOIN workspace_ownership ownership ON ownership.workspace=w.id
             WHERE w.id>$1 ORDER BY w.id LIMIT $2",
                &[&after, &((PAGE_LIMIT + 1) as i64)],
            )
            .await?;
        let items = rows.iter().map(workspace).collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(items, |workspace| &workspace.id))
    }

    pub(crate) async fn account_workspace(
        &self,
        account: &AccountActor,
        id: i64,
    ) -> Result<Workspace> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        bind_account_catalog(&tx, account).await?;
        let row = tx
            .query_opt(
                "SELECT w.id, (p.workspace IS NOT NULL OR ownership.account IS NOT NULL),
                    ownership.name, ownership.organization FROM organizations w
             LEFT JOIN personal_workspaces p ON p.workspace=w.id
             LEFT JOIN workspace_ownership ownership ON ownership.workspace=w.id WHERE w.id=$1",
                &[&id],
            )
            .await?
            .ok_or(FailureCode::NotFound)?;
        workspace(&row)
    }

    pub(crate) async fn list_workspace_projects(
        &self,
        account: &AccountActor,
        workspace: i64,
        after: i64,
    ) -> Result<AccountPage<WorkspaceProject>> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        bind_account_catalog(&tx, account).await?;
        // A left join keeps the visibility check and the page in one snapshot.
        let rows = tx
            .query(
                "SELECT p.id,p.name,p.icon FROM organizations w LEFT JOIN LATERAL (
                SELECT id,name,icon FROM projects WHERE organization=w.id AND id>$2 ORDER BY id LIMIT $3
             ) p ON true WHERE w.id=$1 ORDER BY p.id",
                &[&workspace, &after, &((PAGE_LIMIT + 1) as i64)],
            )
            .await?;
        if rows.is_empty() {
            return Err(FailureCode::NotFound.into());
        }
        let mut items = Vec::new();
        for row in rows {
            let Some(id) = row.try_get::<_, Option<i64>>(0)? else {
                continue;
            };
            items.push(WorkspaceProject {
                id: id.to_string(),
                name: row.try_get(1)?,
                icon: row.try_get(2)?,
            });
        }
        Ok(AccountPage::new(items, |project| &project.id))
    }

    pub(crate) async fn create_workspace_project(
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
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let principal = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        tx.query_one(
            "SELECT public.create_workspace_project($1,$2,$3,$4)",
            &[&workspace, &project, &name, &request_id],
        )
        .await?
        .try_get::<_, Option<i64>>(0)?
        .ok_or(FailureCode::NotFound)?;
        tx.commit().await?;
        tracing::info!(workspace, project, principal, request_id, "project created");
        Ok(WorkspaceProject {
            id: project.to_string(),
            name: Some(name.to_owned()),
            icon: "grid".to_owned(),
        })
    }
}

async fn bind_account_catalog(
    tx: &deadpool_postgres::Transaction<'_>,
    account: &AccountActor,
) -> Result<()> {
    let principal = PostgresStore::bind_actor(tx, account.actor(), ACCOUNT_ACTION, None)
        .await?
        .ok_or(FailureCode::Forbidden)?;
    tx.query_opt(
        "SELECT id FROM principals WHERE id=$1 AND kind='user'",
        &[&principal],
    )
    .await?
    .ok_or(FailureCode::Forbidden)?;
    tx.query_one("SELECT set_config('cloud.account_listing','1',true)", &[])
        .await?;
    Ok(())
}
