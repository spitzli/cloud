use deadpool_postgres::Pool;
use iam::APP_DEPLOY;
use tokio_postgres::Row;
use wire::cloud::{self as w, BuildState, FailureCode};

use crate::{
    application::builds::{BuildAttemptLog, BuildClaim},
    domain::{App, Build, Error, Key, Operation, Project, Result},
    identity::Actor,
};

use super::{
    PostgresStore, bind_project, create_operation, next_generation, nonnegative, runtime_pool,
    snowflake,
};

const READ: &str = "apps.read";

pub(crate) struct WebhookDelivery<'a> {
    pub(crate) integration: &'a str,
    pub(crate) id: &'a str,
    pub(crate) payload_sha256: &'a str,
}

struct NewBuild<'a> {
    project: Project,
    app: App,
    principal: i64,
    expected: i64,
    commit: &'a str,
    key: &'a str,
    webhook: Option<WebhookDelivery<'a>>,
}

impl PostgresStore {
    pub(super) async fn enqueue_build(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
        expected: u32,
        commit: &str,
        key: Key<'_>,
    ) -> Result<w::AppBuild> {
        if expected == 0 || expected == u32::MAX {
            return Err(Error::invalid("expectedGeneration"));
        }
        if !provider::validate_commit(commit) {
            return Err(Error::invalid("commit"));
        }
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let principal = Self::bind_actor(&tx, actor, APP_DEPLOY, Some(&project))
            .await?
            .ok_or(FailureCode::Forbidden)?;
        lock_project(&tx, project).await?;
        self.authorize(&tx, principal, &project, APP_DEPLOY).await?;
        let expected = i64::from(expected);
        if let Some(row) = tx
            .query_opt(
                "SELECT * FROM app_builds WHERE project=$1 AND actor=$2 AND key=$3",
                &[&project.0, &principal, &key.value()],
            )
            .await?
        {
            if row.try_get::<_, i64>("app")? != app.0
                || row.try_get::<_, i64>("expected_generation")? != expected
                || row.try_get::<_, &str>("commit_hash")? != commit
                || row
                    .try_get::<_, Option<&str>>("webhook_delivery")?
                    .is_some()
            {
                return Err(FailureCode::IdempotencyConflict.into());
            }
            return view(&row, project, app);
        }

        let build = self
            .insert_build(
                &tx,
                NewBuild {
                    project,
                    app,
                    principal,
                    expected,
                    commit,
                    key: key.value(),
                    webhook: None,
                },
            )
            .await?;
        tx.commit().await?;
        tracing::info!(
            build = build.id.as_ref().map(|id| id.value.as_str()),
            project = project.0,
            app = app.0,
            principal,
            permission = APP_DEPLOY,
            commit,
            "queued app build"
        );
        Ok(build)
    }

    pub(crate) fn webhook(
        &self,
        project: Project,
        integration: &str,
    ) -> Option<&crate::application::builds::WebhookBinding> {
        self.build_sources
            .as_deref()?
            .webhook(project)
            .filter(|binding| binding.adapter == integration)
    }

    pub(crate) async fn enqueue_webhook_build(
        &self,
        project: Project,
        app: App,
        commit: &str,
        delivery: WebhookDelivery<'_>,
    ) -> Result<Option<w::AppBuild>> {
        let binding = self
            .build_sources
            .as_deref()
            .and_then(|sources| sources.webhook(project))
            .filter(|binding| binding.integration == delivery.integration)
            .ok_or(FailureCode::Forbidden)?;
        if wire::id::parse(&binding.settings.app) != Some(app.0) {
            return Err(FailureCode::Forbidden.into());
        }
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        bind_project(&tx, Some(&project)).await?;
        lock_project(&tx, project).await?;
        let principal: i64 = tx
            .query_opt(
                "SELECT principal FROM build_webhook_actors WHERE project=$1 AND app=$2",
                &[&project.0, &app.0],
            )
            .await?
            .ok_or(FailureCode::Forbidden)?
            .try_get(0)?;
        tx.query_one(
            "SELECT set_config('cloud.principal',$1,true)",
            &[&principal.to_string()],
        )
        .await?;
        self.authorize(&tx, principal, &project, APP_DEPLOY).await?;
        if let Some(row) = tx
            .query_opt(
                "SELECT * FROM app_builds WHERE project=$1 AND app=$2 AND webhook_integration=$3 AND webhook_delivery=$4",
                &[&project.0, &app.0, &delivery.integration, &delivery.id],
            )
            .await?
        {
            if row.try_get::<_, &str>("webhook_payload_sha256")? != delivery.payload_sha256 {
                return Err(FailureCode::IdempotencyConflict.into());
            }
            return view(&row, project, app).map(Some);
        }
        if tx.query_opt(
            "SELECT 1 FROM app_builds WHERE project=$1 AND app=$2 AND webhook_integration=$3 AND commit_hash=$4",
            &[&project.0, &app.0, &delivery.integration, &commit],
        ).await?.is_some() {
            return Ok(None);
        }
        let expected: i64 = tx
            .query_opt(
                "SELECT generation FROM apps WHERE project=$1 AND id=$2",
                &[&project.0, &app.0],
            )
            .await?
            .ok_or(FailureCode::NotFound)?
            .try_get(0)?;
        let key = format!("{}:{}", delivery.integration, delivery.id);
        let build = self
            .insert_build(
                &tx,
                NewBuild {
                    project,
                    app,
                    principal,
                    expected,
                    commit,
                    key: &key,
                    webhook: Some(delivery),
                },
            )
            .await?;
        tx.commit().await?;
        tracing::info!(
            build = build.id.as_ref().map(|id| id.value.as_str()),
            project = project.0,
            app = app.0,
            principal,
            permission = APP_DEPLOY,
            commit,
            "queued webhook build"
        );
        Ok(Some(build))
    }

    pub async fn init_webhook_actor(&self, project: Project, app: App) -> anyhow::Result<i64> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        lock_project(&tx, project).await?;
        if let Some(row) = tx
            .query_opt(
                "SELECT app, principal FROM build_webhook_actors WHERE project=$1",
                &[&project.0],
            )
            .await?
        {
            anyhow::ensure!(
                row.try_get::<_, i64>("app")? == app.0,
                "project already has a webhook actor for another app"
            );
            return Ok(row.try_get("principal")?);
        }
        anyhow::ensure!(
            tx.query_opt(
                "SELECT id FROM apps WHERE project=$1 AND id=$2",
                &[&project.0, &app.0]
            )
            .await?
            .is_some(),
            "app does not exist in this project"
        );
        let principal = snowflake::next(&tx).await?;
        tx.execute(
            "INSERT INTO principals (id,kind) VALUES ($1,'service')",
            &[&principal],
        )
        .await?;
        tx.execute(
            "INSERT INTO project_roles (project,principal,role) VALUES ($1,$2,'deployer')",
            &[&project.0, &principal],
        )
        .await?;
        tx.execute(
            "INSERT INTO build_webhook_actors (project,app,principal) VALUES ($1,$2,$3)",
            &[&project.0, &app.0, &principal],
        )
        .await?;
        tx.execute(
            "INSERT INTO audit (project,actor,action) VALUES ($1,$2,'builds.webhook.init')",
            &[&project.0, &principal],
        )
        .await?;
        tx.commit().await?;
        Ok(principal)
    }

    async fn insert_build(
        &self,
        tx: &deadpool_postgres::Transaction<'_>,
        request: NewBuild<'_>,
    ) -> Result<w::AppBuild> {
        let NewBuild {
            project,
            app,
            principal,
            expected,
            commit,
            key,
            webhook,
        } = request;
        let source = self
            .build_sources
            .as_deref()
            .and_then(|sources| sources.source(project))
            .ok_or(FailureCode::OfferingUnavailable)?;
        next_generation(&**tx, &project, app.0, expected).await?;
        let provider: String = tx
            .query_one(
                "SELECT provider FROM apps WHERE project=$1 AND id=$2",
                &[&project.0, &app.0],
            )
            .await?
            .try_get(0)?;
        if provider != source.provider() {
            return Err(FailureCode::OfferingUnavailable.into());
        }
        let limits = tx
            .query_one(
                "SELECT count(*), coalesce(bool_or(app=$2), false)
               FROM app_builds WHERE project=$1 AND state IN (1,2)",
                &[&project.0, &app.0],
            )
            .await?;
        if limits.try_get::<_, bool>(1)? || limits.try_get::<_, i64>(0)? >= 8 {
            return Err(FailureCode::Busy.into());
        }
        let id = snowflake::next(tx).await?;
        let integration = webhook.as_ref().map(|delivery| delivery.integration);
        let fingerprint = source
            .fingerprint(integration)
            .ok_or(FailureCode::OfferingUnavailable)?;
        let delivery = webhook.as_ref().map(|delivery| delivery.id);
        let payload = webhook.as_ref().map(|delivery| delivery.payload_sha256);
        let row = tx.query_one(
            "INSERT INTO app_builds (project,id,app,actor,key,expected_generation,commit_hash,source_sha256,webhook_integration,webhook_delivery,webhook_payload_sha256)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *",
            &[&project.0, &id, &app.0, &principal, &key, &expected, &commit, &fingerprint, &integration, &delivery, &payload],
        ).await?;
        if integration == Some("github")
            && let Some(target) = source.github_reporting()
        {
            tx.execute(
                "INSERT INTO github_build_reports (project,build,binding_sha256) VALUES ($1,$2,$3)",
                &[&project.0, &id, &target.fingerprint],
            )
            .await?;
        }
        tx.execute(
            "INSERT INTO audit (project,actor,action,build) VALUES ($1,$2,$3,$4)",
            &[
                &project.0,
                &principal,
                &if webhook.is_some() {
                    "builds.webhook.queue"
                } else {
                    "builds.queue"
                },
                &id,
            ],
        )
        .await?;
        view(&row, project, app)
    }

    pub(super) async fn app_build(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
        build: Build,
    ) -> Result<w::AppBuild> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let principal = Self::bind_actor(&tx, actor, READ, Some(&project))
            .await?
            .ok_or(FailureCode::Forbidden)?;
        self.authorize(&tx, principal, &project, READ).await?;
        let row = tx
            .query_opt(
                "SELECT * FROM app_builds WHERE project=$1 AND app=$2 AND id=$3",
                &[&project.0, &app.0, &build.0],
            )
            .await?
            .ok_or(FailureCode::NotFound)?;
        view(&row, project, app)
    }

    pub(crate) async fn finish_build(
        &self,
        claim: &BuildClaim,
        result: std::result::Result<String, FailureCode>,
        logs: Option<BuildAttemptLog>,
    ) -> Result<()> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let project = claim.project;
        bind_project(&tx, Some(&project)).await?;
        lock_project(&tx, project).await?;
        let Some(row) = tx
            .query_opt(
                "SELECT actor FROM app_builds WHERE project=$1 AND id=$2",
                &[&project.0, &claim.id.0],
            )
            .await?
        else {
            return Ok(());
        };
        let principal: i64 = row.try_get("actor")?;
        tx.query_one(
            "SELECT set_config('cloud.principal',$1,true)",
            &[&principal.to_string()],
        )
        .await?;
        let Some(row) = tx
            .query_opt(
                "SELECT app, expected_generation, source_sha256, webhook_integration FROM app_builds
             WHERE project=$1 AND id=$2 AND state=2 AND attempts=$3
               AND lease_until>clock_timestamp() FOR UPDATE",
                &[&project.0, &claim.id.0, &claim.attempt],
            )
            .await?
        else {
            return Ok(());
        };

        let app: i64 = row.try_get("app")?;
        let result = match result {
            Ok(image) => match self
                .build_generation(&tx, claim, app, principal, &row, &image)
                .await
            {
                Ok(generation) => {
                    tx.execute(
                        "UPDATE apps SET generation=$3, image=$4, state=1 WHERE project=$1 AND id=$2",
                        &[&project.0, &app, &generation, &image],
                    ).await?;
                    let op =
                        create_operation(&tx, project.0, app, principal, APP_DEPLOY, generation)
                            .await?;
                    Ok((image, op))
                }
                Err(error) if error.code == FailureCode::Unavailable => return Err(error),
                Err(error) => Err(error.code),
            },
            Err(failure) => Err(failure),
        };
        let (state, image, operation, failure, action) = match &result {
            Ok((image, operation)) => (
                BuildState::DeploymentQueued,
                Some(image),
                Some(*operation),
                None,
                APP_DEPLOY,
            ),
            Err(failure) => (
                BuildState::Failed,
                None,
                None,
                Some(i32::from(*failure)),
                "builds.fail",
            ),
        };
        let changed = tx.execute(
            "UPDATE app_builds SET state=$4, lease_until=NULL, image=$5, operation=$6, failure=$7
             WHERE project=$1 AND id=$2 AND state=2 AND attempts=$3 AND lease_until>clock_timestamp()",
            &[&project.0, &claim.id.0, &claim.attempt, &i32::from(state), &image, &operation, &failure],
        ).await?;
        if changed != 1 {
            // The lease expired while preparing the handoff. Drop the whole transaction.
            return Ok(());
        }
        if let Some(logs) = logs {
            tx.execute(
                "INSERT INTO build_logs (project,app,build,text,truncated) VALUES ($1,$2,$3,$4,$5)",
                &[&project.0, &app, &claim.id.0, &logs.text, &logs.truncated],
            )
            .await?;
        }
        tx.execute(
            "INSERT INTO audit (project,actor,action,operation,build) VALUES ($1,$2,$3,$4,$5)",
            &[&project.0, &principal, &action, &operation, &claim.id.0],
        )
        .await?;
        tx.commit().await?;
        tracing::info!(
            build = claim.id.0,
            project = project.0,
            app,
            principal,
            operation,
            ?state,
            failure,
            "recorded app build outcome"
        );
        Ok(())
    }

    async fn build_generation(
        &self,
        tx: &deadpool_postgres::Transaction<'_>,
        claim: &BuildClaim,
        app: i64,
        principal: i64,
        job: &Row,
        image: &str,
    ) -> Result<i64> {
        let project = claim.project;
        let custom_granted = tx
            .query_one(
                "SELECT public.build_workspace_deploy_grant($1,$2,$3)",
                &[&project.0, &claim.id.0, &claim.attempt],
            )
            .await?
            .try_get::<_, Option<bool>>(0)?
            .ok_or(FailureCode::Forbidden)?;
        if custom_granted {
            if !self
                .iam
                .allows_workspace(principal, APP_DEPLOY, project.0, &[], true)
            {
                return Err(FailureCode::Forbidden.into());
            }
        } else {
            self.authorize(tx, principal, &project, APP_DEPLOY).await?;
        }
        let source = self
            .build_sources
            .as_deref()
            .and_then(|sources| sources.source(project))
            .ok_or(FailureCode::OfferingUnavailable)?;
        let fingerprint: &str = job.try_get("source_sha256")?;
        let webhook = job.try_get::<_, Option<&str>>("webhook_integration")?;
        if webhook.is_some() && tx.query_opt(
            "SELECT principal FROM build_webhook_actors WHERE project=$1 AND app=$2 AND principal=$3",
            &[&project.0, &app, &principal],
        ).await?.is_none() {
            return Err(FailureCode::Forbidden.into());
        }
        if source.fingerprint(webhook) != Some(fingerprint) || !source.accepts(image) {
            return Err(FailureCode::OfferingUnavailable.into());
        }
        let generation =
            next_generation(&**tx, &project, app, job.try_get("expected_generation")?).await?;
        let provider: String = tx
            .query_one(
                "SELECT provider FROM apps WHERE project=$1 AND id=$2",
                &[&project.0, &app],
            )
            .await?
            .try_get(0)?;
        if provider != source.provider() {
            return Err(FailureCode::OfferingUnavailable.into());
        }
        Ok(generation)
    }
}

pub struct PostgresBuildQueue {
    pool: Pool,
}

impl PostgresBuildQueue {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        Ok(Self {
            pool: runtime_pool(dsn, "spitzli_builder").await?,
        })
    }

    pub(crate) async fn claim_build(&self, projects: &[i64]) -> Result<Option<BuildClaim>> {
        let db = self.pool.get().await?;
        let row = db.query_opt(
            "WITH next AS (
                SELECT project,id FROM app_builds
                WHERE project=ANY($1) AND (state=1 OR (state=2 AND lease_until<=clock_timestamp()))
                ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
             )
             UPDATE app_builds b SET state=2, attempts=attempts+1, lease_until=clock_timestamp()+interval '8 minutes'
             FROM next WHERE (b.project,b.id)=(next.project,next.id)
             RETURNING b.project,b.id,b.source_sha256,b.commit_hash,b.attempts,
                       b.webhook_integration",
            &[&projects],
        ).await?;
        row.map(|row| {
            Ok(BuildClaim {
                id: Build(row.try_get("id")?),
                project: Project(row.try_get("project")?),
                fingerprint: row.try_get("source_sha256")?,
                commit: row.try_get("commit_hash")?,
                attempt: row.try_get("attempts")?,
                webhook_integration: row.try_get("webhook_integration")?,
            })
        })
        .transpose()
    }
}

async fn lock_project(tx: &deadpool_postgres::Transaction<'_>, project: Project) -> Result<()> {
    tx.query_opt(
        "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
        &[&project.0],
    )
    .await?
    .ok_or(FailureCode::Forbidden)?;
    Ok(())
}

fn view(row: &Row, project: Project, app: App) -> Result<w::AppBuild> {
    Ok(w::AppBuild {
        project: Some(project.wire()),
        app: Some(app.wire()),
        id: Some(Build(row.try_get("id")?).wire()),
        expected_generation: nonnegative(row.try_get::<_, i64>("expected_generation")?)?,
        commit: row.try_get("commit_hash")?,
        state: row.try_get("state")?,
        attempts: nonnegative(row.try_get::<_, i32>("attempts")?)?,
        image: row.try_get("image")?,
        operation: row
            .try_get::<_, Option<i64>>("operation")?
            .map(|id| Operation(id).wire()),
        failure: row
            .try_get::<_, Option<i32>>("failure")?
            .map(|code| w::Failure { code, field: None }),
    })
}

#[cfg(test)]
mod tests;
