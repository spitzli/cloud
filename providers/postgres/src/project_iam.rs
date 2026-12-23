use crate::pool_error;
use crate::sql_error;
use spitzli_storage::pagination::PageRequest;
pub(super) use spitzli_storage::project_iam::*;
use wire::cloud::FailureCode;

use super::PostgresStore;
use crate::{domain::Result, identity::AccountActor};

const ACCOUNT_ACTION: &str = "account.workspaces";

#[async_trait::async_trait]
impl ProjectIamStore for PostgresStore {
    async fn list_project_iam_members(
        &self,
        account: &AccountActor,
        project: i64,
        page: PageRequest,
    ) -> Result<ProjectMemberPage> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let rows = tx
            .query(
                "SELECT * FROM public.list_project_iam_grants($1,$2)",
                &[&project, &page.after],
            )
            .await
            .map_err(sql_error)?;
        let scope = rows.first().ok_or(FailureCode::NotFound)?;
        let workspace = scope
            .try_get::<_, i64>("workspace")
            .map_err(sql_error)?
            .to_string();
        let can_manage_admins = scope.try_get("can_manage_admins").map_err(sql_error)?;
        let mut items = Vec::new();
        for row in rows.iter().take(page.size()) {
            if let Some(principal) = row
                .try_get::<_, Option<i64>>("principal")
                .map_err(sql_error)?
            {
                items.push(ProjectMember {
                    principal: principal.to_string(),
                    email: row.try_get("email").map_err(sql_error)?,
                    role: row.try_get("role").map_err(sql_error)?,
                });
            }
        }
        let next_cursor = if rows.len() > page.size() {
            items.last().map(|member| member.principal.clone())
        } else {
            None
        };
        Ok(ProjectMemberPage {
            workspace,
            can_manage_admins,
            items,
            next_cursor,
        })
    }

    async fn change_project_iam_member(
        &self,
        account: &AccountActor,
        project: i64,
        target: i64,
        role: Option<ProjectRole>,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let role = role.map(ProjectRole::id);
        let changed = tx
            .query_one(
                "SELECT public.change_project_iam_grant($1,$2,$3,$4)",
                &[&project, &target, &role, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get::<_, Option<bool>>(0)
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        tx.commit().await.map_err(sql_error)?;
        if changed {
            tracing::info!(
                project,
                actor,
                target,
                ?role,
                request_id,
                "project IAM grant changed"
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        domain::Project,
        identity::{AccountActor, Actor},
    };
    use spitzli_storage::workspace_roles::WorkspaceRoleStore as _;

    async fn test_plugin_permission(
        admin: &PostgresStore,
        store: &PostgresStore,
        actor: &impl Fn(i64) -> Actor,
        owner: i64,
        member: i64,
        project: i64,
        peer_project: i64,
    ) -> anyhow::Result<()> {
        use spitzli_storage::{
            extensions::{ExtensionBinding, ExtensionChange, ExtensionStore, ProviderBinding},
            iam_policies::{
                Binding, CustomRoleChange, IamPolicyStore, PolicyEffect, PolicyScope, PolicyTarget,
            },
        };
        let account = AccountActor::new(actor(owner), None);
        let revision = "1".repeat(64);
        let extension = || ExtensionBinding {
            action: "example.iamfixture.v1.status.read",
            manifest_sha256: &revision,
        };
        let permission = extension().action;
        let target = PolicyTarget {
            scope: PolicyScope::Project,
            resource: project,
            effect: PolicyEffect::Allow,
        };
        let neighbor = PolicyTarget {
            resource: peer_project,
            ..target
        };
        let change = || CustomRoleChange {
            id: None,
            expected: 0,
            title: "Plugin reader".to_owned(),
            permissions: vec![permission.to_owned()],
            disabled: false,
        };
        const REQUEST_ID: &str = "0123456789abcdef0123456789abcdef";
        admin
            .change_extension(
                extension(),
                ExtensionChange::Install(ProviderBinding {
                    instance: "default",
                    endpoint: "http://127.0.0.1:19876",
                }),
            )
            .await?;
        assert!(
            !store
                .policy_options(&account, target)
                .await?
                .grantable_permissions
                .iter()
                .any(|id| id == permission)
        );
        assert!(
            store
                .write_custom_role(&account, target, change(), REQUEST_ID)
                .await
                .is_err()
        );
        admin
            .change_extension(
                extension(),
                ExtensionChange::ProjectIam {
                    project: Project(project),
                    enabled: true,
                },
            )
            .await?;
        assert!(
            store
                .policy_options(&account, target)
                .await?
                .grantable_permissions
                .iter()
                .any(|id| id == permission)
        );
        assert!(
            !store
                .policy_options(&account, neighbor)
                .await?
                .grantable_permissions
                .iter()
                .any(|id| id == permission)
        );
        assert!(
            store
                .write_custom_role(&account, neighbor, change(), REQUEST_ID)
                .await
                .is_err()
        );
        let role = store
            .write_custom_role(&account, target, change(), REQUEST_ID)
            .await?;
        assert_eq!(role.permissions, vec![permission]);
        store
            .set_iam_policy(
                &account,
                target,
                0,
                vec![Binding {
                    principal: member.to_string(),
                    grant: role.id.clone(),
                    expires_at: None,
                    tag: None,
                }],
                REQUEST_ID,
            )
            .await?;
        store
            .reauthorize_extension(&actor(member), Project(project), extension())
            .await?;
        assert!(
            store
                .reauthorize_extension(&actor(member), Project(peer_project), extension())
                .await
                .is_err()
        );
        assert!(
            store
                .discover_extension(&actor(member), extension(), None)
                .await?
        );
        let deny = PolicyTarget {
            effect: PolicyEffect::Deny,
            ..target
        };
        store
            .set_iam_policy(
                &account,
                deny,
                0,
                vec![Binding {
                    principal: member.to_string(),
                    grant: permission.to_owned(),
                    expires_at: None,
                    tag: None,
                }],
                REQUEST_ID,
            )
            .await?;
        assert!(
            store
                .reauthorize_extension(&actor(member), Project(project), extension())
                .await
                .is_err()
        );
        assert!(
            !store
                .discover_extension(&actor(member), extension(), None)
                .await?
        );
        store
            .set_iam_policy(&account, deny, 1, Vec::new(), REQUEST_ID)
            .await?;
        admin
            .change_extension(
                extension(),
                ExtensionChange::ProjectIam {
                    project: Project(project),
                    enabled: false,
                },
            )
            .await?;
        assert!(
            !store
                .discover_extension(&actor(member), extension(), None)
                .await?
        );
        let stored = store.list_custom_roles(&account, target).await?;
        let edited = stored.iter().find(|r| r.id == role.id).unwrap();
        assert_eq!(edited.revision, role.revision + 1);
        assert!(edited.permissions.is_empty());
        admin
            .change_extension(
                extension(),
                ExtensionChange::ProjectIam {
                    project: Project(project),
                    enabled: true,
                },
            )
            .await?;
        assert!(
            !store
                .discover_extension(&actor(member), extension(), None)
                .await?
        );
        store
            .set_iam_policy(&account, target, 1, Vec::new(), REQUEST_ID)
            .await?;
        admin
            .change_extension(
                extension(),
                ExtensionChange::ProjectIam {
                    project: Project(project),
                    enabled: false,
                },
            )
            .await?;
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn project_iam_is_scoped_and_workspace_revocation_clears_grants() -> anyhow::Result<()> {
        let admin = PostgresStore::open_admin(&std::env::var("CLOUD_ADMIN_DSN")?).await?;
        let store = PostgresStore::open(&std::env::var("CLOUD_DSN")?, None).await?;
        let mut connection = admin.pool.get().await?;
        let tx = connection.transaction().await?;
        let [
            workspace,
            foreign_workspace,
            foreign_org,
            project,
            peer_project,
            foreign_project,
            owner,
            manager,
            member,
            outsider,
        ] = super::super::snowflake::reserve(&tx).await?;
        let issuer = "https://project-iam.example";
        tx.execute(
            "INSERT INTO organizations (id) VALUES ($1),($2)",
            &[&workspace, &foreign_workspace],
        )
        .await?;
        tx.execute(
            "INSERT INTO projects (id,organization,quota) VALUES ($1,$4,1),($2,$4,1),($3,$5,1)",
            &[
                &project,
                &peer_project,
                &foreign_project,
                &workspace,
                &foreign_workspace,
            ],
        )
        .await?;
        for (principal, container, role) in [
            (owner, workspace, "owner"),
            (manager, workspace, "viewer"),
            (member, workspace, "viewer"),
            (outsider, foreign_workspace, "viewer"),
        ] {
            tx.execute("INSERT INTO principals VALUES ($1,'user')", &[&principal])
                .await?;
            tx.execute(
                "INSERT INTO identities VALUES ($1,$2,$3)",
                &[&issuer, &principal.to_string(), &principal],
            )
            .await?;
            tx.execute(
                "INSERT INTO workspace_memberships (workspace,principal,role,joined_at)
                 VALUES ($1,$2,$3,clock_timestamp())",
                &[&container, &principal, &role],
            )
            .await?;
        }
        tx.execute(
            "INSERT INTO cloud_organizations (id,slug,name) VALUES ($1,'project-iam-fixture','Project IAM fixture')",
            &[&foreign_org],
        )
        .await?;
        tx.execute(
            "INSERT INTO workspace_ownership (workspace,name,organization) VALUES ($1,'Team workspace',$2)",
            &[&foreign_workspace, &foreign_org],
        )
        .await?;
        tx.execute(
            "INSERT INTO organization_memberships (organization,principal,role) VALUES ($1,$2,'owner')",
            &[&foreign_org, &outsider],
        )
        .await?;
        tx.execute(
            "INSERT INTO workspace_memberships (workspace,principal,role,joined_at)
             VALUES ($1,$2,'viewer',clock_timestamp())",
            &[&foreign_workspace, &member],
        )
        .await?;
        // A provisioned grant is independent of the customer-managed grant.
        tx.execute(
            "INSERT INTO project_roles (project,principal,role) VALUES ($1,$2,'viewer')",
            &[&project, &member],
        )
        .await?;
        tx.commit().await?;

        let actor = |principal: i64| Actor {
            issuer: issuer.into(),
            subject: principal.to_string(),
            expiry: u64::MAX,
            scopes: None,
            mcp_token_hash: None,
        };
        test_plugin_permission(&admin, &store, &actor, owner, member, project, peer_project)
            .await?;
        let catalog = store
            .list_workspace_roles(
                &AccountActor::new(actor(owner), None),
                workspace,
                PageRequest::new(0, None)?,
            )
            .await?;
        assert_eq!(
            catalog.available_permissions,
            iam::workspace_permissions().collect::<Vec<_>>(),
        );
        assert_eq!(catalog.predefined[1].name, "Writer");
        assert!(
            catalog.predefined[1]
                .permissions
                .iter()
                .any(|id| id == "apps.deploy")
        );
        assert!(
            !catalog.predefined[1]
                .permissions
                .iter()
                .any(|id| id == "apps.delete")
        );

        let change = |project, caller, target, role: Option<&'static str>| {
            let store = &store;
            async move {
                let mut db = store.pool.get().await?;
                let tx = db.transaction().await?;
                PostgresStore::bind_actor(&tx, &actor(caller), ACCOUNT_ACTION, None).await?;
                let result = tx
                    .query_one(
                        "SELECT public.change_project_iam_grant($1,$2,$3,$4)",
                        &[
                            &project,
                            &target,
                            &role,
                            &"0123456789abcdef0123456789abcdef",
                        ],
                    )
                    .await?
                    .try_get::<_, Option<bool>>(0)?;
                tx.commit().await?;
                Ok::<_, anyhow::Error>(result)
            }
        };
        let allows = |principal, project, action: &'static str| {
            let store = &store;
            async move {
                let mut db = store.pool.get().await?;
                let tx = db.transaction().await?;
                let project = Project(project);
                PostgresStore::bind_actor(&tx, &actor(principal), action, Some(&project)).await?;
                Ok::<_, anyhow::Error>(
                    store
                        .authorize(&tx, principal, &project, action)
                        .await
                        .is_ok(),
                )
            }
        };

        assert_eq!(
            change(project, outsider, member, Some("reader")).await?,
            None
        );
        assert_eq!(
            change(project, owner, outsider, Some("reader")).await?,
            None
        );
        assert_eq!(
            change(project, owner, manager, Some("admin")).await?,
            Some(true)
        );
        assert_eq!(change(project, manager, member, Some("admin")).await?, None);
        assert_eq!(change(project, manager, manager, None).await?, None);
        assert_eq!(
            change(project, manager, member, Some("deployer")).await?,
            Some(true)
        );
        assert_eq!(
            change(foreign_project, outsider, member, Some("deployer")).await?,
            Some(true)
        );
        assert!(allows(member, project, "apps.deploy").await?);
        assert!(allows(member, foreign_project, "apps.deploy").await?);
        assert!(!allows(member, project, "apps.delete").await?);
        assert!(!allows(member, project, "apps.update").await?);
        assert!(!allows(member, peer_project, "apps.deploy").await?);
        assert_eq!(change(project, owner, member, None).await?, Some(true));
        assert_eq!(change(project, owner, member, None).await?, Some(false));
        assert!(!allows(member, project, "apps.deploy").await?);
        assert!(allows(member, foreign_project, "apps.deploy").await?);
        assert!(allows(member, project, "apps.read").await?);
        connection
            .execute(
                "DELETE FROM organization_memberships WHERE organization=$1 AND principal=$2",
                &[&foreign_org, &outsider],
            )
            .await?;
        assert_eq!(change(foreign_project, outsider, member, None).await?, None);
        assert!(allows(member, foreign_project, "apps.deploy").await?);

        tx_revoke_and_rejoin(&connection, workspace, manager).await?;
        assert_eq!(
            change(project, manager, member, Some("reader")).await?,
            None
        );
        assert!(!allows(manager, project, "apps.delete").await?);
        assert_eq!(
            connection
                .query_one(
                    "SELECT count(*) FROM project_iam_audit WHERE project=$1",
                    &[&project]
                )
                .await?
                .get::<_, i64>(0),
            3,
        );

        // Even data written outside the management API needs a live membership
        // in the workspace that currently contains the project.
        connection
            .execute(
                "INSERT INTO project_roles (project,principal,role,customer_managed)
                 VALUES ($1,$2,'project.deployer',true)",
                &[&project, &outsider],
            )
            .await?;
        assert!(!allows(outsider, project, "apps.deploy").await?);
        Ok(())
    }

    async fn tx_revoke_and_rejoin(
        db: &deadpool_postgres::Client,
        workspace: i64,
        principal: i64,
    ) -> anyhow::Result<()> {
        db.execute(
            "UPDATE workspace_memberships SET revoked_at=clock_timestamp() WHERE (workspace,principal)=($1,$2)",
            &[&workspace, &principal],
        )
        .await?;
        db.execute(
            "UPDATE workspace_memberships SET revoked_at=NULL WHERE (workspace,principal)=($1,$2)",
            &[&workspace, &principal],
        )
        .await?;
        Ok(())
    }
}
