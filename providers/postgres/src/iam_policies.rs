use crate::{
    PostgresStore,
    domain::{Error, Project, Result},
    identity::AccountActor,
    pool_error, sql_error,
};
pub(super) use spitzli_storage::iam_policies::*;
use spitzli_storage::pagination::PageRequest;
use spitzli_storage::workspaces::AccountPage;
use wire::cloud::FailureCode;

const ACCOUNT_ACTION: &str = "account.workspaces";

async fn delegated_project_policy(
    tx: &deadpool_postgres::Transaction<'_>,
    project: i64,
) -> Result<Policy> {
    let row = tx
        .query_opt(
            "SELECT revision,bindings FROM public.iam_read_delegated_project_policy($1)",
            &[&project],
        )
        .await
        .map_err(sql_error)?
        .ok_or(FailureCode::NotFound)?;
    let target = PolicyTarget {
        scope: PolicyScope::Project,
        resource: project,
        effect: PolicyEffect::Allow,
    };
    let value: serde_json::Value = row.try_get(1).map_err(sql_error)?;
    Ok(Policy {
        etag: target.etag(row.try_get(0).map_err(sql_error)?),
        bindings: serde_json::from_value(value).map_err(|_| FailureCode::Unavailable)?,
    })
}

#[async_trait::async_trait]
impl IamPolicyStore for PostgresStore {
    async fn set_project_policy_delegate(
        &self,
        account: &AccountActor,
        project: i64,
        principal: i64,
        expires_at: Option<i64>,
        request_id: &str,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        let updated: Option<bool> = tx
            .query_one(
                "SELECT public.iam_set_project_delegate($1,$2,$3,$4)",
                &[&project, &principal, &expires_at, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        match updated {
            None => return Err(FailureCode::NotFound.into()),
            Some(false) => return Err(Error::invalid("delegation")),
            Some(true) => {}
        }
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            actor,
            project,
            principal,
            enabled = expires_at.is_some(),
            request_id,
            "project policy delegation changed"
        );
        Ok(())
    }

    async fn read_delegated_project_policy(
        &self,
        account: &AccountActor,
        project: i64,
    ) -> Result<Policy> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        delegated_project_policy(&tx, project).await
    }

    async fn change_delegated_project_binding(
        &self,
        account: &AccountActor,
        binding: DelegatedProjectBinding,
        request_id: &str,
    ) -> Result<Policy> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        let revision: Option<i64> = tx
            .query_one(
                "SELECT public.iam_write_delegated_project_binding($1,$2,$3,$4,$5,$6,$7)",
                &[
                    &binding.project,
                    &binding.recipient,
                    &binding.role,
                    &binding.expires_at,
                    &binding.remove,
                    &binding.expected,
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
            Some(-2) => return Err(Error::invalid("binding")),
            Some(revision) => revision,
        };
        let policy = delegated_project_policy(&tx, binding.project).await?;
        tx.commit().await.map_err(sql_error)?;
        if revision != binding.expected {
            tracing::info!(
                actor,
                project = binding.project,
                recipient = binding.recipient,
                role = binding.role,
                revision,
                request_id,
                "delegated project policy binding changed"
            );
        }
        Ok(policy)
    }

    async fn set_service_account_impersonator(
        &self,
        account: &AccountActor,
        target: ServiceAccountProject,
        issuer: i64,
        expires_at: i64,
        enabled: bool,
        request_id: &str,
    ) -> Result<i64> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        let revision: Option<i64> = tx
            .query_one(
                "SELECT public.iam_set_service_account_impersonator($1,$2,$3,$4,$5,$6,$7)",
                &[
                    &target.workspace,
                    &target.service_account,
                    &target.project,
                    &issuer,
                    &expires_at,
                    &enabled,
                    &request_id,
                ],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        let revision = match revision {
            None => return Err(FailureCode::NotFound.into()),
            Some(-1) => return Err(Error::invalid("expiresAt")),
            Some(revision) => revision,
        };
        tx.commit().await.map_err(sql_error)?;
        if revision != 0 {
            tracing::info!(
                actor,
                issuer,
                workspace = target.workspace,
                service_account = target.service_account,
                project = target.project,
                enabled,
                revision,
                request_id,
                "service account impersonator changed"
            );
        }
        Ok(revision)
    }

    async fn issue_service_account_access(
        &self,
        account: &AccountActor,
        target: ServiceAccountProject,
        digest: &[u8; 32],
        request_id: &str,
    ) -> Result<i64> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        let credential_expiry =
            i64::try_from(account.actor().expiry).map_err(|_| FailureCode::Unauthenticated)?;
        let expires: Option<i64> = tx
            .query_one(
                "SELECT public.iam_issue_service_account_token($1,$2,$3,$4,$5,$6)",
                &[
                    &target.workspace,
                    &target.service_account,
                    &target.project,
                    &&digest[..],
                    &credential_expiry,
                    &request_id,
                ],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        let expires = expires.ok_or(FailureCode::NotFound)?;
        if expires == 0 {
            return Err(FailureCode::QuotaExhausted.into());
        }
        let project = Project(target.project);
        Self::bind_policy_subject(&tx, actor, &project).await?;
        Self::resolve_project_policy(&tx, actor, &project, SERVICE_ACCOUNT_READ_SCOPE).await?;
        self.authorize_service_account_read(&tx, target.service_account, &project)
            .await?;
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            issuer = actor,
            workspace = target.workspace,
            service_account = target.service_account,
            project = target.project,
            request_id,
            "service account access credential issued"
        );
        Ok(expires)
    }

    async fn list_custom_roles(
        &self,
        account: &AccountActor,
        target: PolicyTarget,
    ) -> Result<Vec<CustomIamRole>> {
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
        tx.query(
            "SELECT * FROM public.iam_custom_roles_for($1,$2,false)",
            &[&target.scope.path(), &target.resource],
        )
        .await
        .map_err(sql_error)?
        .into_iter()
        .map(|row| {
            Ok(CustomIamRole {
                id: row.try_get(0).map_err(sql_error)?,
                title: row.try_get(1).map_err(sql_error)?,
                revision: row.try_get(2).map_err(sql_error)?,
                disabled: row.try_get(3).map_err(sql_error)?,
                permissions: row.try_get(4).map_err(sql_error)?,
            })
        })
        .collect()
    }

    async fn write_custom_role(
        &self,
        account: &AccountActor,
        target: PolicyTarget,
        mut change: CustomRoleChange,
        request_id: &str,
    ) -> Result<CustomIamRole> {
        change.title = change.title.trim().to_owned();
        if !(1..=100).contains(&change.title.chars().count())
            || change.title.chars().any(char::is_control)
        {
            return Err(Error::invalid("title"));
        }
        change.permissions.sort_unstable();
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        let (id, position) = match change.id {
            None if change.expected == 0 && !change.disabled => {
                let position = crate::snowflake::next(&tx).await?;
                (format!("custom.{position}"), position)
            }
            Some(id)
                if change.expected > 0
                    && id
                        .strip_prefix("custom.")
                        .and_then(wire::id::parse)
                        .is_some() =>
            {
                (id, 0)
            }
            _ => return Err(Error::invalid("role")),
        };
        let revision: Option<i64> = tx
            .query_one(
                "SELECT public.iam_write_custom_role($1,$2,$3,$4,$5,$6,$7,$8,$9)",
                &[
                    &target.scope.path(),
                    &target.resource,
                    &id,
                    &position,
                    &change.expected,
                    &change.title,
                    &change.permissions,
                    &change.disabled,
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
            Some(-2) => return Err(Error::invalid("permissions")),
            Some(revision) => revision,
        };
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            actor,
            scope = target.scope.path(),
            resource = target.resource,
            role = id,
            revision,
            request_id,
            "Custom IAM role changed"
        );
        Ok(CustomIamRole {
            id,
            title: change.title,
            permissions: change.permissions,
            revision,
            disabled: change.disabled,
        })
    }

    async fn get_project_tags(&self, account: &AccountActor, project: i64) -> Result<ProjectTags> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        let row = tx
            .query_opt(
                "SELECT revision,tags FROM public.iam_get_project_tags($1)",
                &[&project],
            )
            .await
            .map_err(sql_error)?
            .ok_or(FailureCode::NotFound)?;
        let revision: i64 = row.try_get(0).map_err(sql_error)?;
        let value: serde_json::Value = row.try_get(1).map_err(sql_error)?;
        let tags = serde_json::from_value(value).map_err(|_| FailureCode::Unavailable)?;
        Ok(ProjectTags {
            etag: format!("tags-{project}-{revision}"),
            tags,
        })
    }

    async fn set_project_tags(
        &self,
        account: &AccountActor,
        project: i64,
        expected: i64,
        tags: std::collections::BTreeMap<String, String>,
        request_id: &str,
    ) -> Result<ProjectTags> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        let value = serde_json::to_value(&tags).map_err(|_| FailureCode::Unavailable)?;
        let revision: Option<i64> = tx
            .query_one(
                "SELECT public.iam_set_project_tags($1,$2,$3,$4)",
                &[&project, &expected, &value, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        let revision = match revision {
            None => return Err(FailureCode::NotFound.into()),
            Some(-1) => return Err(FailureCode::StaleGeneration.into()),
            Some(-2) => return Err(Error::invalid("tags")),
            Some(revision) => revision,
        };
        tx.commit().await.map_err(sql_error)?;
        if revision != expected {
            tracing::info!(
                actor,
                project,
                revision,
                request_id,
                "IAM project tags replaced"
            );
        }
        Ok(ProjectTags {
            etag: format!("tags-{project}-{revision}"),
            tags,
        })
    }

    async fn create_iam_group(
        &self,
        account: &AccountActor,
        org: i64,
        name: String,
        request_id: &str,
    ) -> Result<IamGroup> {
        let name = name.trim().to_owned();
        if !(1..=100).contains(&name.chars().count()) || name.chars().any(char::is_control) {
            return Err(Error::invalid("name"));
        }
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        let group = crate::snowflake::next(&tx).await?;
        let created: Option<bool> = tx
            .query_one(
                "SELECT public.iam_create_group($1,$2,$3,$4)",
                &[&org, &group, &name, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        match created {
            None => return Err(FailureCode::NotFound.into()),
            Some(false) => return Err(FailureCode::IdempotencyConflict.into()),
            Some(true) => {}
        }
        tx.commit().await.map_err(sql_error)?;
        tracing::info!(
            actor,
            organization = org,
            group,
            request_id,
            "IAM group created"
        );
        Ok(IamGroup {
            id: group.to_string(),
            name,
            etag: group_etag(org, group, 1),
            members: Vec::new(),
        })
    }

    async fn list_iam_groups(
        &self,
        account: &AccountActor,
        org: i64,
        page: PageRequest,
    ) -> Result<AccountPage<IamGroup>> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        if tx
            .query_opt(
                "SELECT revision FROM public.iam_get_policy('organizations',$1,'allow')",
                &[&org],
            )
            .await
            .map_err(sql_error)?
            .is_none()
        {
            return Err(FailureCode::NotFound.into());
        }
        let rows = tx
            .query(
                "SELECT * FROM public.iam_list_groups($1,$2)",
                &[&org, &page.after],
            )
            .await
            .map_err(sql_error)?;
        let items = rows
            .into_iter()
            .map(|row| {
                let group: i64 = row.try_get(0).map_err(sql_error)?;
                let members: Vec<i64> = row.try_get(3).map_err(sql_error)?;
                Ok(IamGroup {
                    id: group.to_string(),
                    name: row.try_get(1).map_err(sql_error)?,
                    etag: group_etag(org, group, row.try_get(2).map_err(sql_error)?),
                    members: members.into_iter().map(|id| id.to_string()).collect(),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(AccountPage::new(page, items, |group| &group.id))
    }

    async fn set_iam_group_members(
        &self,
        account: &AccountActor,
        org: i64,
        group: i64,
        expected: i64,
        members: Vec<String>,
        request_id: &str,
    ) -> Result<IamGroup> {
        if members.len() > 64 {
            return Err(Error::invalid("members"));
        }
        let mut ids = members
            .iter()
            .map(|value| wire::id::parse(value).ok_or_else(|| Error::invalid("members")))
            .collect::<Result<Vec<_>>>()?;
        ids.sort_unstable();
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let actor = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::NotFound)?;
        let revision: Option<i64> = tx
            .query_one(
                "SELECT public.iam_set_group_members($1,$2,$3,$4,$5)",
                &[&org, &group, &expected, &ids, &request_id],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        let revision = match revision {
            None => return Err(FailureCode::NotFound.into()),
            Some(-1) => return Err(FailureCode::StaleGeneration.into()),
            Some(-2) => return Err(Error::invalid("members")),
            Some(revision) => revision,
        };
        let row = tx
            .query_one(
                "SELECT name FROM public.iam_list_groups($1,$2) WHERE id=$3",
                &[&org, &(group - 1), &group],
            )
            .await
            .map_err(sql_error)?;
        let name = row.try_get(0).map_err(sql_error)?;
        tx.commit().await.map_err(sql_error)?;
        if expected != revision {
            tracing::info!(
                actor,
                organization = org,
                group,
                revision,
                request_id,
                "IAM group members replaced"
            );
        }
        Ok(IamGroup {
            id: group.to_string(),
            name,
            etag: group_etag(org, group, revision),
            members: ids.into_iter().map(|id| id.to_string()).collect(),
        })
    }

    async fn list_iam_projects(
        &self,
        account: &AccountActor,
        page: PageRequest,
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
                &[&page.after],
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
        Ok(AccountPage::new(page, items, |project| &project.id))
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
             WHERE r.release_owned AND r.id<>'owner' AND (r.scope='workspace' OR ($1 AND r.scope='project'))
             GROUP BY r.id ORDER BY r.position",
                &[&(target.scope == PolicyScope::Project)],
            )
            .await
            .map_err(sql_error)?;
        let mut roles = rows
            .into_iter()
            .map(|row| {
                Ok(GrantableRole {
                    id: row.try_get(0).map_err(sql_error)?,
                    title: row.try_get(1).map_err(sql_error)?,
                    permissions: row.try_get(2).map_err(sql_error)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        for row in tx
            .query(
                "SELECT * FROM public.iam_custom_roles_for($1,$2,true)",
                &[&target.scope.path(), &target.resource],
            )
            .await
            .map_err(sql_error)?
        {
            roles.push(GrantableRole {
                id: row.try_get(0).map_err(sql_error)?,
                title: row.try_get(1).map_err(sql_error)?,
                permissions: row.try_get(4).map_err(sql_error)?,
            });
        }
        let permissions = tx.query(
            "SELECT id,position FROM public.iam_permissions
             UNION ALL SELECT g.id,9223372036854775807
             FROM public.iam_project_extension_permissions(CASE WHEN $1='projects' THEN $2::bigint END) g
             ORDER BY position,id",&[&target.scope.path(),&target.resource],
        ).await.map_err(sql_error)?.into_iter().map(|row|row.try_get(0).map_err(sql_error))
            .collect::<Result<Vec<_>>>()?;
        let grantable_permissions = tx
            .query(
                "SELECT id FROM public.iam_list_grantable_permissions($1,$2)",
                &[&target.scope.path(), &target.resource],
            )
            .await
            .map_err(sql_error)?
            .into_iter()
            .map(|row| row.try_get(0).map_err(sql_error))
            .collect::<Result<Vec<_>>>()?;
        Ok(PolicyOptions {
            roles,
            permissions,
            grantable_permissions,
        })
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
                "SELECT public.iam_set_tagged_policy($1,$2,$3,$4,$5,$6)",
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
            .map_err(|error| {
                if error
                    .as_db_error()
                    .and_then(|db| db.constraint())
                    .is_some_and(|constraint| {
                        matches!(
                            constraint,
                            "iam_binding_group_scope" | "iam_binding_custom_role_scope"
                        )
                    })
                {
                    Error::invalid("bindings")
                } else {
                    sql_error(error)
                }
            })?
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

    async fn explain_iam_permissions(
        &self,
        account: &AccountActor,
        project: i64,
        mut permissions: Vec<String>,
    ) -> Result<Vec<PermissionDecision>> {
        if permissions.len() > 32 || permissions.iter().any(|permission| permission.len() > 128) {
            return Err(Error::invalid("permissions"));
        }
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        let project = Project(project);
        let principal =
            match Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, Some(&project)).await {
                Ok(principal) => principal,
                Err(error) if error.code == FailureCode::Forbidden => None,
                Err(error) => return Err(error),
            };
        if principal.is_some() {
            tx.query_opt(
                "SELECT id FROM projects WHERE id=$1 FOR SHARE",
                &[&project.0],
            )
            .await
            .map_err(sql_error)?;
        }
        permissions.sort_unstable();
        permissions.dedup();
        let mut decisions = Vec::new();
        for permission in permissions {
            let reason = if !iam::workspace_permissions().any(|known| known == permission) {
                PermissionReason::UnsupportedPermission
            } else if let Some(principal) = principal {
                match self.authorize(&tx, principal, &project, &permission).await {
                    Ok(()) => PermissionReason::Allowed,
                    Err(error)
                        if error.code == FailureCode::Forbidden
                            && error.field == Some("iamDeny") =>
                    {
                        PermissionReason::DenyPolicy
                    }
                    Err(error) if error.code == FailureCode::Forbidden => PermissionReason::NoGrant,
                    Err(error) => return Err(error),
                }
            } else {
                PermissionReason::NoGrant
            };
            decisions.push(PermissionDecision {
                permission,
                allowed: matches!(reason, PermissionReason::Allowed),
                reason,
            });
        }
        Ok(decisions)
    }

    async fn test_iam_permissions(
        &self,
        account: &AccountActor,
        project: i64,
        permissions: Vec<String>,
    ) -> Result<Vec<String>> {
        Ok(self
            .explain_iam_permissions(account, project, permissions)
            .await?
            .into_iter()
            .filter(|decision| decision.allowed)
            .map(|decision| decision.permission)
            .collect())
    }
}
