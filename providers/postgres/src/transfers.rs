use crate::pool_error;
use crate::sql_error;
use deadpool_postgres::Transaction;
use spitzli_storage::pagination::PageRequest;
pub(super) use spitzli_storage::transfers::*;
use tokio_postgres::Row;
use wire::cloud::FailureCode;

use super::{PostgresStore, snowflake, workspaces::AccountPage};
use crate::{
    domain::{Error, Project, Result},
    identity::AccountActor,
};

const ACCOUNT_ACTION: &str = "account.workspaces";

fn transfer(row: &Row) -> Result<Transfer> {
    Ok(Transfer {
        id: row.try_get::<_, i64>("id").map_err(sql_error)?.to_string(),
        kind: row.try_get("kind").map_err(sql_error)?,
        resource_id: row
            .try_get::<_, i64>("resource_id")
            .map_err(sql_error)?
            .to_string(),
        destination_kind: row.try_get("destination_kind").map_err(sql_error)?,
        destination_id: row
            .try_get::<_, i64>("destination_id")
            .map_err(sql_error)?
            .to_string(),
        proposed_by: row
            .try_get::<_, i64>("proposed_by")
            .map_err(sql_error)?
            .to_string(),
        status: row.try_get("status").map_err(sql_error)?,
        expires_at: row.try_get("expires_at").map_err(sql_error)?,
        can_accept: row.try_get("can_accept").map_err(sql_error)?,
        can_cancel: row.try_get("can_cancel").map_err(sql_error)?,
    })
}

async fn account(tx: &Transaction<'_>, actor: &AccountActor) -> Result<i64> {
    let principal = PostgresStore::bind_actor(tx, actor.actor(), ACCOUNT_ACTION, None)
        .await?
        .ok_or(FailureCode::Forbidden)?;
    tx.query_opt(
        "SELECT id FROM principals WHERE id=$1 AND kind='user'",
        &[&principal],
    )
    .await
    .map_err(sql_error)?
    .ok_or(FailureCode::Forbidden)?;
    Ok(principal)
}

fn outcome(result: Option<i32>) -> Result<()> {
    match result {
        Some(1) => Ok(()),
        Some(0) => Err(Error {
            code: FailureCode::Busy,
            field: Some("transferState"),
        }),
        Some(-2) => Err(Error {
            code: FailureCode::Busy,
            field: Some("projectDependencies"),
        }),
        _ => Err(FailureCode::NotFound.into()),
    }
}

impl PostgresStore {
    fn project_has_build_source(&self, project: i64) -> bool {
        self.build_sources
            .as_ref()
            .is_some_and(|sources| sources.source(Project(project)).is_some())
    }
}

#[async_trait::async_trait]
impl TransferStore for PostgresStore {
    async fn list_transfers(
        &self,
        actor: &AccountActor,
        page: PageRequest,
    ) -> Result<TransferPage> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = account(&tx, actor).await?;
        let rows = tx
            .query(
                "SELECT * FROM public.list_resource_transfers(NULL,$1)",
                &[&page.after],
            )
            .await
            .map_err(sql_error)?;
        let items = rows.iter().map(transfer).collect::<Result<Vec<_>>>()?;
        Ok(TransferPage {
            principal: principal.to_string(),
            page: AccountPage::new(page, items, |item| &item.id),
        })
    }

    async fn propose_transfer(
        &self,
        actor: &AccountActor,
        source: TransferSource,
        destination: TransferDestination,
        request_id: &str,
    ) -> Result<Transfer> {
        if self.organization_only && matches!(destination, TransferDestination::Account(_)) {
            return Err(FailureCode::NotFound.into());
        }
        let (workspace, project) = match source {
            TransferSource::Workspace(id) => (Some(id), None),
            TransferSource::Project(id) => (None, Some(id)),
        };
        let (destination_kind, destination_id) = match destination {
            TransferDestination::Account(id) => ("account", id),
            TransferDestination::Organization(id) => ("organization", id),
            TransferDestination::Workspace(id) => ("workspace", id),
        };

        let mut connection = self.pool.get().await.map_err(pool_error)?;
        // Release the global ID allocator before acquiring parent or project locks.
        let allocation = connection.transaction().await.map_err(sql_error)?;
        let principal = account(&allocation, actor).await?;
        let id = snowflake::next(&allocation).await?;
        allocation.commit().await.map_err(sql_error)?;

        let tx = connection.transaction().await.map_err(sql_error)?;
        account(&tx, actor).await?;
        let configured_source = project.is_some_and(|id| self.project_has_build_source(id));
        let status = tx
            .query_one(
                "SELECT public.propose_resource_transfer($1,$2,$3,$4,$5,$6,$7)",
                &[
                    &id,
                    &workspace,
                    &project,
                    &destination_kind,
                    &destination_id,
                    &request_id,
                    &configured_source,
                ],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        outcome(status)?;
        let offer = transfer(
            &tx.query_one("SELECT * FROM public.list_resource_transfers($1,0)", &[&id])
                .await
                .map_err(sql_error)?,
        )?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            transfer = id,
            principal,
            request_id,
            "resource transfer proposed"
        );
        Ok(offer)
    }

    async fn finish_transfer(
        &self,
        actor: &AccountActor,
        id: i64,
        accept: bool,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = account(&tx, actor).await?;
        let command = if accept {
            if self.organization_only && tx.query_opt(
                "SELECT 1 FROM public.list_resource_transfers($1,0) WHERE destination_kind='account' AND can_accept",
                &[&id],
            ).await.map_err(sql_error)?.is_some() {
                return Err(FailureCode::NotFound.into());
            }
            if let Some(offer) = tx
                .query_opt(
                    "SELECT resource_id FROM public.list_resource_transfers($1,0) WHERE kind='project' AND can_accept",
                    &[&id],
                )
                .await.map_err(sql_error)?
                && self.project_has_build_source(offer.try_get(0).map_err(sql_error)?)
            {
                return outcome(Some(-2));
            }
            "SELECT public.accept_resource_transfer($1,$2)"
        } else {
            "SELECT public.cancel_resource_transfer($1,$2)"
        };
        let status = match tx.query_one(command, &[&id, &request_id]).await {
            // A project or workspace with live instances keeps its owner.
            Err(error) if crate::in_use(&error) => Some(-2),
            row => row.map_err(sql_error)?.try_get(0).map_err(sql_error)?,
        };
        outcome(status)?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            transfer = id,
            principal,
            accept,
            request_id,
            "resource transfer resolved"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires a disposable PostgreSQL sandbox"]
    async fn transfers_require_destination_approval_and_remain_scoped() -> anyhow::Result<()> {
        let admin = PostgresStore::open_admin(&std::env::var("CLOUD_ADMIN_DSN")?).await?;
        let mut connection = admin.pool.get().await?;
        let tx = connection.transaction().await?;
        tx.batch_execute(
            r#"
            INSERT INTO principals(id,kind) VALUES (71001,'user'),(71002,'user'),(71003,'user');
            INSERT INTO identities(issuer,subject,principal) VALUES
                ('https://transfers.example','source',71001),
                ('https://transfers.example','recipient',71002),
                ('https://transfers.example','other',71003);
            INSERT INTO organizations(id) VALUES (72001),(72002),(72003);
            INSERT INTO projects(id,organization,quota,account_managed) VALUES
                (73001,72001,1,false),(73003,72002,1,true),
                (73004,72002,1,true),(73005,72002,1,false),(73006,72002,1,true);
            INSERT INTO workspace_memberships(workspace,principal,role,joined_at) VALUES
                (72001,71001,'owner',now()),(72001,71002,'viewer',now()),
                (72002,71001,'owner',now()),
                (72003,71002,'owner',now()),(72003,71003,'viewer',now());
            INSERT INTO personal_workspaces VALUES (71001,72001,73001);
            INSERT INTO cloud_organizations(id,name,slug) VALUES
                (74001,'Transfer source','transfer-source'),(74002,'Transfer destination','transfer-destination');
            INSERT INTO organization_memberships(organization,principal,role)
              VALUES (74001,71001,'owner'),(74002,71002,'owner');
            INSERT INTO workspace_ownership(workspace,name,organization)
              VALUES (72002,'Source workspace',74001),(72003,'Destination workspace',74002);
            SET LOCAL ROLE spitzli_api;
            SELECT set_config('cloud.issuer','https://transfers.example',true),
                   set_config('cloud.subject','source',true),set_config('cloud.principal','71001',true);
            DO $test$
            BEGIN
              ASSERT public.iam_set_tagged_policy('workspaces',72001,'allow',0,
                '[{"principal":"71003","grant":"writer"}]'::jsonb,
                '11111111111111111111111111111111') = -2, 'unknown role must not create a policy';
              ASSERT public.iam_set_tagged_policy('workspaces',72001,'allow',0,
                '[{"principal":"71003","grant":"operator"}]'::jsonb,
                '11111111111111111111111111111111') = 1;
              ASSERT public.propose_resource_transfer(75001,72001,NULL,'account',71002,
                '11111111111111111111111111111111') = 1, 'personal owner must be able to propose';
              ASSERT public.propose_resource_transfer(75009,72001,NULL,'account',71003,
                '11111111111111111111111111111111') = 0, 'at most one pending workspace offer';
              ASSERT public.accept_resource_transfer(75001,'11111111111111111111111111111111') IS NULL,
                'source may not accept for recipient';
            END
            $test$;
            SELECT set_config('cloud.subject','other',true),set_config('cloud.principal','71003',true);
            DO $test$
            BEGIN
              ASSERT NOT EXISTS (SELECT 1 FROM public.list_resource_transfers(75001,0)),
                'unrelated principal must not see the offer';
              ASSERT public.accept_resource_transfer(75001,'22222222222222222222222222222222') IS NULL;
              ASSERT public.cancel_resource_transfer(75001,'22222222222222222222222222222222') IS NULL;
            END
            $test$;
            SELECT set_config('cloud.subject','recipient',true),set_config('cloud.principal','71002',true);
            DO $test$
            BEGIN
              ASSERT (SELECT can_accept FROM public.list_resource_transfers(75001,0));
              ASSERT public.accept_resource_transfer(75001,'33333333333333333333333333333333') = 1;
              ASSERT public.accept_resource_transfer(75001,'33333333333333333333333333333333') = 1,
                'recipient retry must be idempotent';
              ASSERT public.propose_resource_transfer(75005,72001,NULL,'organization',74002,
                '33333333333333333333333333333333') = 1;
              ASSERT public.accept_resource_transfer(75005,'33333333333333333333333333333333') = 1;
            END
            $test$;
            SELECT set_config('cloud.subject','source',true),set_config('cloud.principal','71001',true);
            DO $test$
            BEGIN
              ASSERT public.propose_resource_transfer(75006,72001,NULL,'account',71001,
                '44444444444444444444444444444444') IS NULL, 'explicit workspace membership cannot transfer another owner’s resource';
              ASSERT public.create_workspace_project(72002,73002,'New project',
                '44444444444444444444444444444444') = 73002;
              ASSERT public.iam_set_tagged_policy('projects',73002,'allow',0,
                '[{"principal":"71003","grant":"project.deployer"}]'::jsonb,
                '44444444444444444444444444444444') = 1;
              ASSERT public.propose_resource_transfer(75002,NULL,73002,'workspace',72003,
                '44444444444444444444444444444444') = 1;
              ASSERT public.propose_resource_transfer(75007,NULL,73005,'workspace',72003,
                '44444444444444444444444444444444') = -2, 'operator-managed projects must not be transferable';
              ASSERT public.propose_resource_transfer(75008,NULL,73003,'workspace',72003,
                '44444444444444444444444444444444',true) = -2, 'configured build source must block a transfer';
              ASSERT public.propose_resource_transfer(75003,NULL,73003,'workspace',72003,
                '44444444444444444444444444444444') = 1;
              ASSERT public.propose_resource_transfer(75004,NULL,73004,'workspace',72003,
                '44444444444444444444444444444444') = 1;
              ASSERT public.propose_resource_transfer(75010,NULL,73006,'workspace',72003,
                '44444444444444444444444444444444') = 1;
              ASSERT public.cancel_resource_transfer(75004,'44444444444444444444444444444444') = 1;
            END
            $test$;
            RESET ROLE;
            INSERT INTO project_roles(project,principal,role) VALUES (73003,71001,'viewer');
            SET LOCAL ROLE spitzli_api;
            SELECT set_config('cloud.subject','recipient',true),set_config('cloud.principal','71002',true);
            DO $test$
            BEGIN
              ASSERT public.accept_resource_transfer(75002,'55555555555555555555555555555555') = 1;
              ASSERT public.accept_resource_transfer(75002,'55555555555555555555555555555555') = 1;
              ASSERT public.accept_resource_transfer(75003,'55555555555555555555555555555555') = -2,
                'new project grants must block acceptance';
              ASSERT public.accept_resource_transfer(75004,'55555555555555555555555555555555') = 0;
            END
            $test$;
            RESET ROLE;
            UPDATE workspace_memberships SET role='viewer' WHERE (workspace,principal)=(72002,71001);
            UPDATE organization_memberships SET role='member' WHERE (organization,principal)=(74001,71001);
            SET LOCAL ROLE spitzli_api;
            DO $test$
            BEGIN
              ASSERT public.accept_resource_transfer(75010,'55555555555555555555555555555555') = 0,
                'the source proposer must still be authorized at acceptance';
            END
            $test$;
            RESET ROLE;
            DO $test$
            BEGIN
              ASSERT (SELECT organization FROM workspace_ownership WHERE workspace=72001)=74002;
              ASSERT NOT EXISTS (SELECT 1 FROM personal_workspaces WHERE principal=71001),
                'moved default workspace must release the old account pointer';
              ASSERT (SELECT role FROM workspace_memberships WHERE (workspace,principal)=(72001,71001))='owner';
              ASSERT (SELECT role FROM workspace_memberships WHERE (workspace,principal)=(72001,71002))='owner';
              ASSERT (SELECT role FROM workspace_memberships WHERE (workspace,principal)=(72003,71003))='viewer';
              ASSERT (SELECT organization FROM projects WHERE id=73002)=72003;
              ASSERT NOT EXISTS (SELECT 1 FROM iam_bindings
                WHERE (scope,resource) IN (('projects',73002),('workspaces',72001)));
              ASSERT (SELECT revision FROM iam_policies WHERE (scope,resource,effect)=('projects',73002,'allow'))=2,
                'project transfer must retire the previous ETag';
              ASSERT (SELECT revision FROM iam_policies WHERE (scope,resource,effect)=('workspaces',72001,'allow'))=3,
                'both workspace transfers must advance its prior policy revision';
              ASSERT (SELECT organization FROM projects WHERE id=73003)=72002;
              ASSERT (SELECT count(*) FROM resource_transfer_audit WHERE transfer=75002)=2;
            END
            $test$;
            "#,
        )
        .await?;
        tx.rollback().await?;
        Ok(())
    }
}
