use crate::cached::Cached as _;
use crate::pool_error;
use crate::sql_error;
pub(super) use spitzli_storage::extensions::*;
use tokio_postgres::{GenericClient, IsolationLevel};
use wire::cloud::FailureCode;

use super::PostgresStore;
use crate::{
    domain::{Project, Result},
    identity::Actor,
};

fn persistence(state: &ProviderState) -> (&'static str, &'static str) {
    match state {
        ProviderState::Active => ("active", "provider_enabled"),
        ProviderState::Draining => ("draining", "provider_draining"),
        ProviderState::Disabled => ("disabled", "provider_disabled"),
    }
}

#[derive(Default)]
struct Audit<'a> {
    event: &'static str,
    project: Option<i64>,
    principal: Option<i64>,
    provider: Option<&'a str>,
    revision: Option<&'a str>,
}

impl PostgresStore {
    async fn extension_grant(
        &self,
        tx: &deadpool_postgres::Transaction<'_>,
        actor: &Actor,
        project: Project,
        binding: &ExtensionBinding<'_>,
    ) -> Result<()> {
        let principal = Self::bind_actor(tx, actor, binding.action, Some(&project))
            .await?
            .ok_or(FailureCode::Forbidden)?;
        tracing::Span::current().record("principal", principal);
        let granted = tx.query_opt_cached(
            "SELECT 1 FROM extension_revisions r
             WHERE r.action=$3 AND r.manifest_sha256=$4 AND r.approved
               AND (EXISTS (SELECT 1 FROM project_action_grants g WHERE (g.project,g.principal,g.action)=($1,$2,$3))
                 OR EXISTS (SELECT 1 FROM public.iam_extension_role_projects($3,$2) g WHERE g.project=$1))
               AND NOT public.iam_extension_denied($1,$2,$3)",
            &[&project.0, &principal, &binding.action, &binding.manifest_sha256],
        ).await.map_err(sql_error)?.is_some();
        if !self
            .iam
            .allows_extension(principal, binding.action, project.0, granted)
        {
            return Err(FailureCode::Forbidden.into());
        }
        Ok(())
    }

    /// Operator mutations and their audit entry must commit together.
    pub async fn change_extension(
        &self,
        binding: ExtensionBinding<'_>,
        change: ExtensionChange<'_>,
    ) -> anyhow::Result<()> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let action = binding.action;
        let revision = binding.manifest_sha256;
        let installed = if matches!(change, ExtensionChange::Install(_)) {
            tx.execute(
                "INSERT INTO read_extensions (action) VALUES ($1) ON CONFLICT DO NOTHING",
                &[&action],
            )
            .await?
                != 0
        } else {
            false
        };
        anyhow::ensure!(
            tx.query_opt(
                "SELECT action FROM read_extensions WHERE action=$1 FOR NO KEY UPDATE",
                &[&action],
            )
            .await?
            .is_some(),
            "extension is not installed"
        );

        let previous = match &change {
            ExtensionChange::Upgrade { previous_sha256 } => *previous_sha256,
            _ => revision,
        };
        let previous_approved = if installed {
            false
        } else {
            let approved: bool = tx.query_opt(
                "SELECT approved FROM extension_revisions WHERE action=$1 AND manifest_sha256=$2",
                &[&action, &previous],
            ).await?.ok_or_else(|| anyhow::anyhow!("extension installation does not match the manifest"))?.try_get(0)?;
            anyhow::ensure!(
                approved
                    || matches!(
                        change,
                        ExtensionChange::RetireRevision | ExtensionChange::RestoreRevision
                    ),
                "extension revision is retired; restore it explicitly"
            );
            approved
        };

        let (changed, audit) = match change {
            ExtensionChange::Install(provider) => {
                if installed {
                    tx.execute(
                        "INSERT INTO extension_revisions (action,manifest_sha256) VALUES ($1,$2)",
                        &[&action, &revision],
                    )
                    .await?;
                    add_provider(&*tx, action, provider).await?;
                } else {
                    anyhow::ensure!(
                        provider_state(&*tx, action, provider).await?.is_some(),
                        "extension installation does not match the provider binding"
                    );
                }
                (
                    u64::from(installed),
                    Audit {
                        event: "installed",
                        provider: Some(provider.instance),
                        revision: Some(revision),
                        ..Audit::default()
                    },
                )
            }
            ExtensionChange::AddProvider(provider) => {
                let added = add_provider(&*tx, action, provider).await?;
                (
                    added,
                    Audit {
                        event: "provider_added",
                        provider: Some(provider.instance),
                        ..Audit::default()
                    },
                )
            }
            ExtensionChange::Provider(provider, state) => {
                anyhow::ensure!(
                    provider_state(&*tx, action, provider).await?.is_some(),
                    "provider instance is not registered"
                );
                let (state, event) = persistence(&state);
                let changed = tx.execute(
                    "UPDATE extension_providers SET state=$3 WHERE action=$1 AND instance=$2 AND state<>$3",
                    &[&action, &provider.instance, &state],
                ).await?;
                (
                    changed,
                    Audit {
                        event,
                        provider: Some(provider.instance),
                        ..Audit::default()
                    },
                )
            }
            ExtensionChange::RemoveProvider(provider) => {
                let state = provider_state(&*tx, action, provider).await?;
                anyhow::ensure!(
                    state.as_deref() != Some("active"),
                    "drain or disable the provider before removing it"
                );
                let removed = tx
                    .execute(
                        "DELETE FROM extension_providers WHERE action=$1 AND instance=$2",
                        &[&action, &provider.instance],
                    )
                    .await?;
                (
                    removed,
                    Audit {
                        event: "provider_removed",
                        provider: Some(provider.instance),
                        ..Audit::default()
                    },
                )
            }
            ExtensionChange::Upgrade { .. } => {
                let added = tx
                    .execute(
                        "INSERT INTO extension_revisions (action,manifest_sha256) VALUES ($1,$2) ON CONFLICT DO NOTHING",
                        &[&action, &revision],
                    )
                    .await?;
                let approved: bool = tx.query_one(
                    "SELECT approved FROM extension_revisions WHERE action=$1 AND manifest_sha256=$2",
                    &[&action, &revision],
                ).await?.try_get(0)?;
                anyhow::ensure!(
                    approved,
                    "extension revision is retired; restore it explicitly"
                );
                (
                    added,
                    Audit {
                        event: "revision_approved",
                        revision: Some(revision),
                        ..Audit::default()
                    },
                )
            }
            ExtensionChange::RetireRevision | ExtensionChange::RestoreRevision => {
                let restore = matches!(change, ExtensionChange::RestoreRevision);
                if previous_approved && !restore {
                    let count: i64 = tx
                        .query_one(
                            "SELECT count(*) FROM extension_revisions WHERE action=$1 AND approved",
                            &[&action],
                        )
                        .await?
                        .try_get(0)?;
                    anyhow::ensure!(count > 1, "keep at least one approved extension revision");
                }
                let changed = tx.execute(
                    "UPDATE extension_revisions SET approved=$3 WHERE action=$1 AND manifest_sha256=$2 AND approved<>$3",
                    &[&action, &revision, &restore],
                ).await?;
                let event = if restore {
                    "revision_restored"
                } else {
                    "revision_retired"
                };
                (
                    changed,
                    Audit {
                        event,
                        revision: Some(revision),
                        ..Audit::default()
                    },
                )
            }
            ExtensionChange::ProjectIam { project, enabled } => {
                let workspace: i64 = tx
                    .query_opt(
                        "SELECT organization FROM projects WHERE id=$1",
                        &[&project.0],
                    )
                    .await?
                    .ok_or_else(|| anyhow::anyhow!("project does not exist"))?
                    .try_get(0)?;
                tx.query_one(
                    "SELECT id FROM organizations WHERE id=$1 FOR SHARE",
                    &[&workspace],
                )
                .await?;
                anyhow::ensure!(
                    tx.query_opt(
                        "SELECT id FROM projects WHERE (id,organization)=($1,$2) FOR UPDATE",
                        &[&project.0, &workspace],
                    )
                    .await?
                    .is_some(),
                    "project changed while updating extension availability"
                );
                let (sql, event) = if enabled {
                    (
                        "INSERT INTO project_extension_permissions (project,action)
                      VALUES ($1,$2) ON CONFLICT DO NOTHING",
                        "project_iam_enabled",
                    )
                } else {
                    (
                        "DELETE FROM project_extension_permissions WHERE (project,action)=($1,$2)",
                        "project_iam_disabled",
                    )
                };
                let changed = tx.execute(sql, &[&project.0, &action]).await?;
                (
                    changed,
                    Audit {
                        event,
                        project: Some(project.0),
                        revision: Some(revision),
                        ..Audit::default()
                    },
                )
            }
            ExtensionChange::Grant {
                project,
                identity,
                enabled,
            } => {
                let principal: i64 = tx
                    .query_opt(
                        "SELECT principal FROM identities WHERE issuer=$1 AND subject=$2",
                        &[&identity.issuer(), &identity.subject()],
                    )
                    .await?
                    .ok_or_else(|| anyhow::anyhow!("identity is not bound to a Cloud principal"))?
                    .try_get(0)?;
                anyhow::ensure!(
                    tx.query_opt(
                        "SELECT id FROM projects WHERE id=$1 FOR KEY SHARE",
                        &[&project.0]
                    )
                    .await?
                    .is_some(),
                    "project does not exist"
                );
                let (sql, event) = if enabled {
                    (
                        "INSERT INTO project_action_grants (project, principal, action) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
                        "granted",
                    )
                } else {
                    (
                        "DELETE FROM project_action_grants WHERE project=$1 AND principal=$2 AND action=$3",
                        "revoked",
                    )
                };
                let changed = tx.execute(sql, &[&project.0, &principal, &action]).await?;
                (
                    changed,
                    Audit {
                        event,
                        project: Some(project.0),
                        principal: Some(principal),
                        ..Audit::default()
                    },
                )
            }
        };
        if changed != 0 {
            tx.execute(
                "INSERT INTO extension_audit (event, action, project, principal, provider_instance, manifest_sha256)
                 VALUES ($1,$2,$3,$4,$5,$6)",
                &[&audit.event, &action, &audit.project, &audit.principal, &audit.provider, &audit.revision],
            ).await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

async fn add_provider(
    db: &impl GenericClient,
    action: &str,
    provider: ProviderBinding<'_>,
) -> anyhow::Result<u64> {
    let count = db
        .execute(
            "INSERT INTO extension_providers (action,instance,endpoint) VALUES ($1,$2,$3)
         ON CONFLICT (action,instance) DO NOTHING",
            &[&action, &provider.instance, &provider.endpoint],
        )
        .await?;
    anyhow::ensure!(
        provider_state(db, action, provider).await?.is_some(),
        "provider instance is not registered"
    );
    Ok(count)
}

async fn provider_state(
    db: &impl GenericClient,
    action: &str,
    provider: ProviderBinding<'_>,
) -> anyhow::Result<Option<String>> {
    let Some(row) = db
        .query_opt(
            "SELECT endpoint,state FROM extension_providers WHERE action=$1 AND instance=$2",
            &[&action, &provider.instance],
        )
        .await?
    else {
        return Ok(None);
    };
    anyhow::ensure!(
        row.try_get::<_, &str>("endpoint")? == provider.endpoint,
        "provider endpoint does not match the registered instance"
    );
    Ok(Some(row.try_get("state")?))
}

async fn active_provider(
    db: &deadpool_postgres::Transaction<'_>,
    action: &str,
    providers: &[ProviderBinding<'_>],
) -> Result<Option<usize>> {
    let instances: Vec<_> = providers.iter().map(|provider| provider.instance).collect();
    let endpoints: Vec<_> = providers.iter().map(|provider| provider.endpoint).collect();
    let candidate = db.query_opt_cached(
        "SELECT c.ordinality FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS c(instance,endpoint,ordinality)
         JOIN extension_providers p ON p.instance=c.instance AND p.endpoint=c.endpoint
         WHERE p.action=$1 AND p.state='active' ORDER BY c.ordinality LIMIT 1",
        &[&action, &instances, &endpoints],
    ).await.map_err(sql_error)?;
    candidate
        .map(|row| {
            usize::try_from(row.try_get::<_, i64>(0).map_err(sql_error)? - 1)
                .map_err(|_| FailureCode::Unavailable.into())
        })
        .transpose()
}

#[async_trait::async_trait]
impl ExtensionStore for PostgresStore {
    async fn discover_extension(
        &self,
        actor: &Actor,
        binding: ExtensionBinding<'_>,
        providers: Option<&[ProviderBinding<'_>]>,
    ) -> Result<bool> {
        actor.require_active()?;
        if !actor.permits(binding.action) {
            return Ok(false);
        }
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection
            .build_transaction()
            .read_only(true)
            .isolation_level(IsolationLevel::RepeatableRead)
            .start()
            .await
            .map_err(sql_error)?;
        let Some(principal) = Self::bind_actor(&tx, actor, binding.action, None).await? else {
            return Ok(false);
        };
        tx.query_one_cached(
            "SELECT set_config('cloud.extension_discovery_action',$1,true)",
            &[&binding.action],
        )
        .await
        .map_err(sql_error)?;
        // A project may authorize the action directly or through its custom IAM roles.
        let grant = tx
            .query_opt_cached(
                "SELECT g.project FROM (
                SELECT d.project FROM project_action_grants d WHERE (d.principal,d.action)=($1,$2)
                UNION
                SELECT p.project FROM public.iam_extension_role_projects($2,$1) p
             ) g JOIN extension_revisions r ON r.action=$2 AND r.manifest_sha256=$3 AND r.approved
             WHERE NOT public.workspace_project_blocked(g.project)
               AND NOT public.iam_extension_denied(g.project,$1,$2)
             ORDER BY g.project LIMIT 1",
                &[&principal, &binding.action, &binding.manifest_sha256],
            )
            .await
            .map_err(sql_error)?;
        let Some(grant) = grant else {
            return Ok(false);
        };
        let allowed = self.iam.allows_extension(
            principal,
            binding.action,
            grant.try_get("project").map_err(sql_error)?,
            true,
        ) && match providers {
            Some(providers) => active_provider(&tx, binding.action, providers)
                .await?
                .is_some(),
            None => true,
        };
        tx.commit().await.map_err(sql_error)?;
        Ok(allowed)
    }

    async fn reauthorize_extension(
        &self,
        actor: &Actor,
        project: Project,
        binding: ExtensionBinding<'_>,
    ) -> Result<()> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection
            .build_transaction()
            .isolation_level(IsolationLevel::RepeatableRead)
            .start()
            .await
            .map_err(sql_error)?;
        self.extension_grant(&tx, actor, project, &binding).await?;
        tx.commit().await.map_err(sql_error)?;
        Ok(())
    }

    async fn authorize_extension(
        &self,
        actor: &Actor,
        project: Project,
        binding: ExtensionBinding<'_>,
        providers: &[ProviderBinding<'_>],
        has_configuration: bool,
    ) -> Result<(usize, Option<super::installation_config::PluginSnapshot>)> {
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection
            .build_transaction()
            .isolation_level(IsolationLevel::RepeatableRead)
            .start()
            .await
            .map_err(sql_error)?;
        self.extension_grant(&tx, actor, project, &binding).await?;
        let provider = active_provider(&tx, binding.action, providers)
            .await?
            .ok_or(FailureCode::OfferingUnavailable)?;
        let configuration = if has_configuration {
            let instance = providers
                .get(provider)
                .ok_or(FailureCode::OfferingUnavailable)?
                .instance;
            let stored = super::installation_config::plugin_snapshot(
                &*tx,
                binding.action,
                binding.manifest_sha256,
                instance,
            )
            .await
            .map_err(|_| FailureCode::Unavailable)?
            .ok_or(FailureCode::OfferingUnavailable)?;
            (stored.revision != 0).then_some(stored)
        } else {
            None
        };
        tx.commit().await.map_err(sql_error)?;
        Ok((provider, configuration))
    }
}
