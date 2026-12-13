use crate::{
    PostgresStore,
    domain::{Error, Project, Result},
    identity::AccountActor,
    pool_error, sql_error,
};
pub(super) use spitzli_storage::iam_policies::*;
use wire::cloud::FailureCode;

const ACCOUNT_ACTION: &str = "account.workspaces";

#[async_trait::async_trait]
impl IamPolicyStore for PostgresStore {
    async fn list_iam_projects(
        &self,
        account: &AccountActor,
        after: i64,
    ) -> Result<
        spitzli_storage::workspaces::AccountPage<spitzli_storage::workspaces::WorkspaceProject>,
    > {
        use spitzli_storage::workspaces::{AccountPage, WorkspaceProject};
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        let rows = tx
            .query(
                "SELECT id,name,icon FROM public.iam_list_projects($1)",
                &[&after],
            )
            .await
            .map_err(sql_error)?;
        let items = rows
            .into_iter()
            .map(|row| {
                Ok(WorkspaceProject {
                    id: row.try_get::<_, i64>(0).map_err(sql_error)?.to_string(),
                    name: row.try_get(1).map_err(sql_error)?,
                    icon: row.try_get(2).map_err(sql_error)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(items, |project| &project.id))
    }

    async fn inherited_iam_policies(
        &self,
        account: &AccountActor,
        target: PolicyTarget,
    ) -> Result<Vec<InheritedPolicy>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        if tx
            .query_opt(
                "SELECT revision FROM public.iam_get_policy($1,$2,'allow')",
                &[&target.scope.path(), &target.resource],
            )
            .await
            .map_err(sql_error)?
            .is_none()
        {
            return Err(FailureCode::NotFound.into());
        }
        let rows = tx.query(
            "SELECT scope,resource,effect,revision,bindings FROM public.iam_visible_policy_ancestors($1,$2)",
            &[&target.scope.path(), &target.resource],
        ).await.map_err(sql_error)?;
        rows.into_iter()
            .map(|row| {
                let scope: String = row.try_get(0).map_err(sql_error)?;
                let id: i64 = row.try_get(1).map_err(sql_error)?;
                let effect: String = row.try_get(2).map_err(sql_error)?;
                let revision: i64 = row.try_get(3).map_err(sql_error)?;
                let value: serde_json::Value = row.try_get(4).map_err(sql_error)?;
                Ok(InheritedPolicy {
                    policy: Policy {
                        etag: format!("{scope}-{id}-{effect}-{revision}"),
                        bindings: serde_json::from_value(value)
                            .map_err(|_| FailureCode::Unavailable)?,
                    },
                    scope,
                    resource_id: id.to_string(),
                    effect,
                })
            })
            .collect()
    }

    async fn policy_options(
        &self,
        account: &AccountActor,
        target: PolicyTarget,
    ) -> Result<PolicyOptions> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        if tx
            .query_opt(
                "SELECT revision FROM public.iam_get_policy($1,$2,'allow')",
                &[&target.scope.path(), &target.resource],
            )
            .await
            .map_err(sql_error)?
            .is_none()
        {
            return Err(FailureCode::NotFound.into());
        }
        let rows = tx
            .query(
                "SELECT r.id,r.title,array_agg(p.permission ORDER BY p.position)
             FROM public.iam_roles r JOIN public.iam_role_permissions p ON p.role=r.id
             WHERE r.id<>'owner' AND (r.scope='workspace' OR ($1 AND r.scope='project'))
             GROUP BY r.id ORDER BY r.position",
                &[&(target.scope == PolicyScope::Project)],
            )
            .await
            .map_err(sql_error)?;
        let roles = rows
            .into_iter()
            .map(|row| {
                Ok(GrantableRole {
                    id: row.try_get(0).map_err(sql_error)?,
                    title: row.try_get(1).map_err(sql_error)?,
                    permissions: row.try_get(2).map_err(sql_error)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let permissions = iam::workspace_permissions().map(str::to_owned).collect();
        Ok(PolicyOptions { roles, permissions })
    }

    async fn get_iam_policy(&self, account: &AccountActor, target: PolicyTarget) -> Result<Policy> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        let row = tx
            .query_opt(
                "SELECT revision,bindings FROM public.iam_get_policy($1,$2,$3)",
                &[&target.scope.path(), &target.resource, &target.effect.id()],
            )
            .await
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        let value: serde_json::Value = row.try_get(1).map_err(sql_error)?;
        Ok(Policy {
            etag: target.etag(row.try_get(0).map_err(sql_error)?),
            bindings: serde_json::from_value(value).map_err(|_| FailureCode::Unavailable)?,
        })
    }

    async fn set_iam_policy(
        &self,
        account: &AccountActor,
        target: PolicyTarget,
        expected: i64,
        mut bindings: Vec<Binding>,
        request_id: &str,
    ) -> Result<Policy> {
        if bindings.len() > 64
            || bindings.iter().any(|binding| {
                wire::id::parse(&binding.principal).is_none()
                    || binding.grant.is_empty()
                    || binding.grant.len() > 128
                    || binding
                        .expires_at
                        .is_some_and(|until| !(1..=253402300799).contains(&until))
            })
        {
            return Err(Error::invalid("bindings"));
        }
        let count = bindings.len();
        bindings.sort_unstable();
        bindings.dedup();
        if count != bindings.len() {
            return Err(Error::invalid("bindings"));
        }
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let principal = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        let value = serde_json::to_value(&bindings).map_err(|_| FailureCode::Unavailable)?;
        let revision: Option<i64> = tx
            .query_one(
                "SELECT public.iam_set_policy($1,$2,$3,$4,$5,$6)",
                &[
                    &target.scope.path(),
                    &target.resource,
                    &target.effect.id(),
                    &expected,
                    &value,
                    &request_id,
                ],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        let revision = match revision {
            None => return Err(FailureCode::NotFound.into()),
            Some(-1) => return Err(FailureCode::StaleGeneration.into()),
            Some(-2) => return Err(Error::invalid("bindings")),
            Some(revision) => revision,
        };
        tx.commit().await.map_err(sql_error)?;
        if revision != expected {
            tracing::info!(
                actor = principal,
                scope = target.scope.path(),
                resource = target.resource,
                effect = target.effect.id(),
                revision,
                request_id,
                "IAM policy replaced"
            );
        }
        Ok(Policy {
            etag: target.etag(revision),
            bindings,
        })
    }

    async fn test_iam_permissions(
        &self,
        account: &AccountActor,
        project: i64,
        mut permissions: Vec<String>,
    ) -> Result<Vec<String>> {
        if permissions.len() > 32 {
            return Err(Error::invalid("permissions"));
        }
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let project = Project(project);
        let principal =
            match Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, Some(&project)).await {
                Ok(Some(principal)) => principal,
                Ok(None) => return Ok(Vec::new()),
                Err(error) if error.code == FailureCode::Forbidden => return Ok(Vec::new()),
                Err(error) => return Err(error),
            };
        tx.query_opt(
            "SELECT id FROM projects WHERE id=$1 FOR SHARE",
            &[&project.0],
        )
        .await
        .map_err(sql_error)?;
        let mut allowed = Vec::new();
        permissions.sort_unstable();
        permissions.dedup();
        for action in permissions {
            if !iam::workspace_permissions().any(|known| known == action) {
                continue;
            }
            match self.authorize(&tx, principal, &project, &action).await {
                Ok(()) => allowed.push(action),
                Err(error) if error.code == FailureCode::Forbidden => {}
                Err(error) => return Err(error),
            }
        }
        Ok(allowed)
    }
}
