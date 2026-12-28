use spitzli_domain::{self as domain, identity};
use spitzli_storage as storage;
use spitzli_storage::health::HealthStore;
use std::{sync::Arc, time::Duration};

use deadpool_postgres::{Manager, Pool, Runtime};
use iam::{Evaluator, known_role};
use tokio_postgres::{NoTls, Row};
use wire::cloud as w;

pub(crate) mod app_domains;
pub mod file_areas;
mod file_objects;
pub use file_objects::PostgresFileCleanup;
mod iam_policies;
pub mod instance_jobs;
pub(crate) mod instances;
pub use instances::{InstanceReveal, OperatorInstanceReveal};
pub(crate) mod mcp_delegations;
pub(crate) mod organizations;
pub(crate) mod project_iam;
pub(crate) mod transfers;
pub(crate) mod workload_exchange;
pub(crate) mod workload_identity;
pub(crate) mod workspace_members;
pub(crate) mod workspace_roles;
pub(crate) mod workspaces;

use crate::{
    domain::{App, Build, Change, Error, Key, Operation, Project, Result},
    identity::Actor,
    storage::builds::BuildSources,
};

use cached::Cached as _;
use spitzli_storage::ControlStore;

mod app_builds;
mod build_logs;
mod cached;
pub mod domain_routes;
mod extensions;
pub(crate) mod github_console;
mod github_reports;
mod identity_links;
pub(crate) mod identity_organizations;
pub mod installation_config;
pub mod mail;
mod migrations;
pub mod plugin_database;
pub mod plugin_events;
pub mod plugin_queue;
pub mod plugin_runtime;
mod queue;
pub mod queue_metrics;
#[cfg(test)]
mod rls_tests;
pub mod saas;
mod snowflake;
mod socket_sessions;
mod workload_logs;

pub use app_builds::PostgresBuildQueue;

pub use github_reports::PostgresGithubReports;
pub use queue::PostgresJobStore;

fn sql_error(error: tokio_postgres::Error) -> Error {
    tracing::warn!(
        sqlstate = error.code().map(tokio_postgres::error::SqlState::code),
        "database request failed"
    );
    w::FailureCode::Unavailable.into()
}

/// Live instances block an ownership change or archive (migration 0062).
fn in_use(error: &tokio_postgres::Error) -> bool {
    error.code() == Some(&tokio_postgres::error::SqlState::OBJECT_IN_USE)
}

fn pool_error(_: deadpool_postgres::PoolError) -> Error {
    w::FailureCode::Unavailable.into()
}

#[derive(Clone)]
pub struct PostgresStore {
    pool: Pool,
    read_pool: Pool,
    iam: Arc<Evaluator>,
    offering: Option<String>,
    max_replicas: u32,
    private_http_provider: Option<String>,
    build_sources: Option<Arc<BuildSources>>,
    organization_only: bool,
    reveal: Option<Arc<instances::InstanceReveal>>,
}

const OLTP_SESSION_OPTIONS: &str = "-c TimeZone=UTC -c statement_timeout=30000 -c idle_in_transaction_session_timeout=60000 -c jit=off -c max_parallel_workers_per_gather=0";
pub const DEFAULT_POOL_SIZE: usize = 8;
const DEFAULT_APPLICATION_NAME: &str = "spitzli-server";

fn open_pool(dsn: &str) -> anyhow::Result<Pool> {
    let mut config: tokio_postgres::Config = dsn.parse()?;
    anyhow::ensure!(
        !config.get_hosts().is_empty()
            && config.get_hosts().iter().all(|host| match host {
                tokio_postgres::config::Host::Tcp(host) => host
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback()),
                tokio_postgres::config::Host::Unix(_) => true,
            }),
        "Core database requires a local connection"
    );
    if config.get_application_name().is_none() {
        config.application_name(DEFAULT_APPLICATION_NAME);
    }
    let merged_options = match config.get_options() {
        Some(existing) if !existing.trim().is_empty() => {
            format!("{OLTP_SESSION_OPTIONS} {existing}")
        }
        _ => OLTP_SESSION_OPTIONS.to_string(),
    };
    config.options(&merged_options);
    Ok(Pool::builder(Manager::new(config, NoTls))
        .runtime(Runtime::Tokio1)
        .wait_timeout(Some(Duration::from_secs(2)))
        .create_timeout(Some(Duration::from_secs(2)))
        .max_size(DEFAULT_POOL_SIZE)
        .build()?)
}

pub async fn migrate(dsn: &str) -> anyhow::Result<()> {
    migrations::run(&open_pool(dsn)?).await
}

async fn runtime_pool(dsn: &str, required: &str) -> anyhow::Result<Pool> {
    let pool = open_pool(dsn)?;
    let db = pool.get().await?;
    let valid: bool = db.query_one(
        "SELECT current_user = session_user AND NOT (rolsuper OR rolbypassrls OR rolcreaterole)
          AND pg_has_role(current_user, $1::name, 'USAGE')
          AND NOT EXISTS (
              SELECT 1 FROM pg_roles runtime
              WHERE runtime.rolname IN ('spitzli_api', 'spitzli_worker', 'spitzli_builder', 'spitzli_reporter', 'spitzli_event_relay', 'spitzli_queue_consumer', 'spitzli_event_dispatcher', 'spitzli_mail', 'spitzli_reveal', 'spitzli_operator_reveal')
                AND runtime.rolname <> $1::name
                AND pg_has_role(current_user, runtime.oid, 'MEMBER')
          )
          AND NOT pg_has_role(current_user, (SELECT datdba FROM pg_database WHERE datname=current_database()), 'MEMBER')
          AND NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname='public' AND c.relrowsecurity AND pg_has_role(current_user,c.relowner,'MEMBER'))
          AND (CASE WHEN $1::name = 'spitzli_builder'
            THEN row_security_active(to_regclass('public.app_builds'))
            WHEN $1::name = 'spitzli_reporter'
            THEN row_security_active(to_regclass('public.github_build_reports'))
            WHEN $1::name = 'spitzli_queue_consumer'
            THEN row_security_active(to_regclass('public.plugin_queue_messages'))
            WHEN $1::name = 'spitzli_event_dispatcher'
            THEN row_security_active(to_regclass('public.plugin_event_deliveries'))
              AND row_security_active(to_regclass('public.plugin_event_subscriptions'))
            WHEN $1::name = 'spitzli_mail'
            THEN row_security_active(to_regclass('public.mail_delivery'))
            WHEN $1::name IN ('spitzli_reveal', 'spitzli_operator_reveal')
            THEN row_security_active(to_regclass('public.instance_secrets'))
            WHEN $1::name = 'spitzli_event_relay'
            THEN row_security_active(to_regclass('public.plugin_event_outbox'))
            ELSE row_security_active(to_regclass('public.apps'))
          END)
         FROM pg_roles WHERE rolname=current_user",
        &[&required],
    ).await?.try_get(0)?;
    anyhow::ensure!(
        valid,
        "Core requires a restricted {required} database login and an applied schema"
    );
    migrations::verify(&**db).await?;
    drop(db);
    Ok(pool)
}

impl PostgresStore {
    pub async fn open(dsn: &str, offering: Option<String>) -> anyhow::Result<Self> {
        let pool = runtime_pool(dsn, "spitzli_api").await?;
        let db = pool.get().await?;
        workspace_roles::verify_iam_catalog(&**db).await?;
        drop(db);
        Self::new(pool, offering)
    }

    pub async fn open_admin(dsn: &str) -> anyhow::Result<Self> {
        let pool = open_pool(dsn)?;
        migrations::run(&pool).await?;
        Self::new(pool, None)
    }

    pub async fn with_read_dsn(mut self, read_dsn: &str) -> anyhow::Result<Self> {
        self.read_pool = runtime_pool(read_dsn, "spitzli_api").await?;
        Ok(self)
    }

    /// Change how many connections the primary pool may open.
    pub fn with_pool_size(self, size: usize) -> Self {
        self.pool.resize(size);
        self
    }

    pub fn write_pool(&self) -> &Pool {
        &self.pool
    }

    pub fn read_pool(&self) -> &Pool {
        &self.read_pool
    }

    fn new(pool: Pool, offering: Option<String>) -> anyhow::Result<Self> {
        Ok(Self {
            read_pool: pool.clone(),
            pool,
            iam: Arc::new(Evaluator::new()?),
            offering,
            max_replicas: provider::MAX_REPLICAS,
            private_http_provider: None,
            build_sources: None,
            organization_only: false,
            reveal: None,
        })
    }

    /// Route customer secret reveals through the dedicated reveal login.
    pub fn with_instance_reveal(mut self, reveal: Option<Arc<instances::InstanceReveal>>) -> Self {
        self.reveal = reveal;
        self
    }

    pub fn with_replica_limit(mut self, max_replicas: u32) -> Self {
        self.max_replicas = max_replicas;
        self
    }

    pub fn with_private_http(mut self, instance: Option<String>) -> Self {
        self.private_http_provider = instance;
        self
    }

    pub fn with_build_sources(mut self, sources: Option<Arc<BuildSources>>) -> Self {
        self.build_sources = sources;
        self
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn test_pool(&self) -> &Pool {
        &self.pool
    }

    #[cfg(any(test, feature = "test-support"))]
    pub async fn allocate_test_id(tx: &deadpool_postgres::Transaction<'_>) -> Result<i64> {
        snowflake::next(tx).await
    }

    async fn bind_actor(
        db: &deadpool_postgres::Transaction<'_>,
        actor: &Actor,
        action: &str,
        project: Option<&Project>,
    ) -> Result<Option<i64>> {
        actor.require_active()?;
        if !actor.permits(action) {
            return Err(w::FailureCode::Forbidden.into());
        }
        db.query_one(
            &db.prepare_cached(
                "SELECT set_config('cloud.issuer',$1,true), set_config('cloud.subject',$2,true),
                    set_config('cloud.project',$3,true)",
            )
            .await
            .map_err(sql_error)?,
            &[&actor.issuer, &actor.subject, &project_setting(project)],
        )
        .await
        .map_err(sql_error)?;
        let row = db
            .query_opt(
                &db.prepare_cached(
                    "SELECT principal, set_config('cloud.principal', principal::text, true),
                        COALESCE(public.workspace_project_membership($3,principal),false)
                     FROM identities WHERE issuer=$1 AND subject=$2",
                )
                .await
                .map_err(sql_error)?,
                &[
                    &actor.issuer,
                    &actor.subject,
                    &project.map(|project| project.0),
                ],
            )
            .await
            .map_err(sql_error)?;
        let Some(row) = row else { return Ok(None) };
        if row.try_get::<_, bool>(2).map_err(sql_error)? {
            return Err(w::FailureCode::Forbidden.into());
        }
        mcp_delegations::check_delegation(db, actor, action, project).await?;
        Ok(Some(row.try_get(0).map_err(sql_error)?))
    }

    async fn bind_policy_subject(
        tx: &deadpool_postgres::Transaction<'_>,
        principal: i64,
        project: &Project,
    ) -> Result<()> {
        tx.query_one_cached(
            "SELECT set_config('cloud.project',$1,true), set_config('cloud.principal',$2,true)",
            &[&project.0.to_string(), &principal.to_string()],
        )
        .await
        .map_err(sql_error)?;
        Ok(())
    }

    async fn authorize_service_account_read(
        &self,
        tx: &deadpool_postgres::Transaction<'_>,
        principal: i64,
        project: &Project,
    ) -> Result<()> {
        Self::bind_policy_subject(tx, principal, project).await?;
        let (roles, custom) =
            Self::resolve_project_policy(tx, principal, project, "apps.read").await?;
        let roles: Vec<_> = roles.iter().map(String::as_str).collect();
        if self
            .iam
            .allows_workspace(principal, "apps.read", project.0, &roles, custom)
        {
            Ok(())
        } else {
            Err(w::FailureCode::Forbidden.into())
        }
    }

    async fn resolve_project_policy(
        tx: &deadpool_postgres::Transaction<'_>,
        principal: i64,
        project: &Project,
        action: &str,
    ) -> Result<(Vec<String>, bool)> {
        let locked: bool = tx
            .query_one_cached(
                "SELECT public.iam_lock_project_policies($1,$2)",
                &[&project.0, &principal],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        if !locked {
            return Err(w::FailureCode::Forbidden.into());
        }
        let rows = tx
            .query_cached(
                "SELECT role,denial,custom_granted FROM public.iam_resolve_project_action($1,$2,$3)",
                &[&project.0, &principal, &action],
            )
            .await
            .map_err(sql_error)?;
        let mut roles = Vec::new();
        let mut custom_granted = false;
        for row in rows {
            let denial: Option<&str> = row.try_get(1).map_err(sql_error)?;
            if denial == Some(action) {
                return Err(Error {
                    code: w::FailureCode::Forbidden,
                    field: Some("iamDeny"),
                });
            }
            if let Some(role) = row.try_get::<_, Option<String>>(0).map_err(sql_error)?
                && !role.starts_with("custom.")
            {
                roles.push(role);
            }
            custom_granted |= row.try_get::<_, bool>(2).map_err(sql_error)?;
        }
        Ok((roles, custom_granted))
    }

    async fn authorize(
        &self,
        db: &deadpool_postgres::Transaction<'_>,
        principal: i64,
        project: &Project,
        action: &str,
    ) -> Result<()> {
        let (inherited, mut custom_granted) =
            Self::resolve_project_policy(db, principal, project, action).await?;
        // The project_roles CHECK restricts project.* roles to managed principal grants.
        let rows = db
            .query(
                &db.prepare_cached(
                    "SELECT r.role, false AS custom_granted
             FROM project_roles r JOIN projects p ON p.id=r.project
             WHERE r.project=$1 AND (
                 (r.customer_managed AND r.principal=$2 AND EXISTS (
                     SELECT 1 FROM workspace_memberships m
                     WHERE m.workspace=p.organization AND m.principal=$2 AND m.revoked_at IS NULL
                 )) OR (NOT r.customer_managed AND (r.principal=$2 OR EXISTS (
                     SELECT 1 FROM teams t JOIN members m ON m.team=t.id
                     WHERE t.id=r.team AND t.organization=p.organization AND m.principal=$2
                 )))
             )
             UNION ALL
             SELECT m.role, CASE WHEN m.custom_role IS NOT NULL
                 THEN COALESCE(public.workspace_custom_role_allows(p.id,$2,$3),false) ELSE false END
             FROM workspace_memberships m JOIN projects p ON p.organization=m.workspace
             WHERE p.id=$1 AND m.principal=$2 AND m.revoked_at IS NULL",
                )
                .await
                .map_err(sql_error)?,
                &[&project.0, &principal, &action],
            )
            .await
            .map_err(sql_error)?;
        let mut roles: Vec<&str> = inherited.iter().map(String::as_str).collect();
        for row in &rows {
            if let Some(role) = row.try_get::<_, Option<&str>>(0).map_err(sql_error)? {
                if !known_role(role) {
                    return Err(w::FailureCode::Forbidden.into());
                }
                roles.push(role);
            }
            custom_granted |= row.try_get::<_, bool>(1).map_err(sql_error)?;
        }
        if self
            .iam
            .allows_workspace(principal, action, project.0, &roles, custom_granted)
        {
            Ok(())
        } else {
            Err(w::FailureCode::Forbidden.into())
        }
    }

    async fn authorize_app_read(
        &self,
        tx: &deadpool_postgres::Transaction<'_>,
        actor: &Actor,
        project: &Project,
    ) -> Result<()> {
        let principal = Self::bind_actor(tx, actor, "apps.read", Some(project))
            .await?
            .ok_or(w::FailureCode::Forbidden)?;
        tx.query_opt_cached(
            "SELECT id FROM projects WHERE id=$1 FOR SHARE",
            &[&project.0],
        )
        .await
        .map_err(sql_error)?;
        self.authorize(tx, principal, project, "apps.read").await
    }
}

fn project_setting(project: Option<&Project>) -> String {
    project
        .map(|project| project.0.to_string())
        .unwrap_or_default()
}

async fn bind_project(
    db: &deadpool_postgres::Transaction<'_>,
    project: Option<&Project>,
) -> Result<()> {
    db.query_one_cached(
        "SELECT set_config('cloud.project',$1,true)",
        &[&project_setting(project)],
    )
    .await
    .map_err(sql_error)?;
    Ok(())
}

#[async_trait::async_trait]
impl ControlStore for PostgresStore {
    async fn validate_mcp_actor(&self, actor: &Actor) -> Result<()> {
        if actor.mcp_token_hash.is_none() {
            return Ok(());
        }
        let mut connection = self.pool.get().await.map_err(pool_error)?;
        let tx = connection.transaction().await.map_err(sql_error)?;
        Self::bind_actor(&tx, actor, mcp_delegations::READ, None)
            .await?
            .ok_or(w::FailureCode::Unauthenticated)?;
        Ok(())
    }
    fn builds_enabled(&self) -> bool {
        self.build_sources.is_some()
    }

    async fn queue_build(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
        generation: u32,
        commit: &str,
        key: Key<'_>,
    ) -> Result<w::AppBuild> {
        self.enqueue_build(actor, project, app, generation, commit, key)
            .await
    }

    async fn build(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
        build: Build,
    ) -> Result<w::AppBuild> {
        self.app_build(actor, project, app, build).await
    }

    async fn discover(&self, actor: &Actor, action: &str) -> Result<bool> {
        actor.require_active()?;
        if !actor.permits(action) || (action == "apps.create" && self.offering.is_none()) {
            return Ok(false);
        }
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        let Some(principal) = Self::bind_actor(&tx, actor, action, None).await? else {
            return Ok(false);
        };
        tx.query_one_cached("SELECT set_config('cloud.account_listing','1',true)", &[])
            .await
            .map_err(sql_error)?;
        let mut after = 0_i64;
        loop {
            let projects = tx
                .query_cached(
                    "SELECT projects.id FROM projects
                 WHERE projects.id>$1
                   AND ($2::bytea IS NULL OR EXISTS (
                       SELECT 1 FROM mcp_delegations d JOIN mcp_delegation_permissions p ON p.delegation=d.id
                       WHERE d.token_hash=$2 AND p.project=projects.id AND p.action=$3 AND p.revoked_at IS NULL
                         AND d.revoked_at IS NULL AND d.expires_at>clock_timestamp()))
                 ORDER BY projects.id LIMIT 32",
                    &[&after, &actor.mcp_token_hash.as_ref().map(|hash| &hash[..]), &action],
                )
                .await.map_err(sql_error)?;
            for row in &projects {
                let project = Project(row.try_get(0).map_err(sql_error)?);
                bind_project(&tx, Some(&project)).await?;
                match self.authorize(&tx, principal, &project, action).await {
                    Ok(()) => return Ok(true),
                    Err(error) if error.code == w::FailureCode::Forbidden => {}
                    Err(error) => return Err(error),
                }
                after = project.0;
            }
            if projects.len() < 32 {
                break;
            }
            bind_project(&tx, None).await?;
        }
        Ok(false)
    }

    async fn accept(
        &self,
        actor: &Actor,
        project: Project,
        key: Key<'_>,
        change: Change,
    ) -> Result<w::OperationReceipt> {
        let intent = serde_json::to_vec(&change).map_err(|_| w::FailureCode::Unavailable)?;
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        let action = change.action();
        let principal = Self::bind_actor(&tx, actor, action, Some(&project))
            .await?
            .ok_or(w::FailureCode::Forbidden)?;
        tx.query_opt(
            &tx.prepare_cached("SELECT id FROM projects WHERE id=$1 FOR UPDATE")
                .await
                .map_err(sql_error)?,
            &[&project.0],
        )
        .await
        .map_err(sql_error)?
        .ok_or(w::FailureCode::Forbidden)?;
        self.authorize(&tx, principal, &project, action).await?;
        if let Some(row) = tx
            .query_opt(
                &tx.prepare_cached(
                    "SELECT k.intent, k.operation, o.app FROM idempotency k
             JOIN operations o ON (o.project, o.id)=(k.project, k.operation)
             WHERE k.project=$1 AND k.actor=$2 AND k.action=$3 AND k.key=$4",
                )
                .await
                .map_err(sql_error)?,
                &[&project.0, &principal, &action, &key.value()],
            )
            .await
            .map_err(sql_error)?
        {
            let previous: &[u8] = row.try_get("intent").map_err(sql_error)?;
            if previous != intent {
                return Err(w::FailureCode::IdempotencyConflict.into());
            }
            return Ok(domain::receipt(
                row.try_get("app").map_err(sql_error)?,
                row.try_get("operation").map_err(sql_error)?,
            ));
        }

        if let Change::Create { spec, .. } | Change::Update { spec, .. } = &change {
            if u32::try_from(spec.replicas).is_ok_and(|replicas| replicas > self.max_replicas) {
                return Err(Error::invalid("replicas"));
            }
            if spec.http.is_some() && self.private_http_provider.is_none() {
                return Err(w::FailureCode::OfferingUnavailable.into());
            }
        }

        let (app, generation, ids) = match change {
            Change::Create { name, spec } => {
                let provider = self
                    .offering
                    .as_ref()
                    .ok_or(w::FailureCode::OfferingUnavailable)?;
                if tx
                    .execute(
                        &tx.prepare_cached("UPDATE projects SET reserved=reserved+1 WHERE id=$1 AND reserved<quota").await.map_err(sql_error)?,
                        &[&project.0],
                    )
                    .await.map_err(sql_error)?
                    == 0
                {
                    return Err(w::FailureCode::QuotaExhausted.into());
                }
                let [app, operation, event] = snowflake::reserve(&tx).await?;
                tx.execute(
                    &tx.prepare_cached("INSERT INTO apps (project,id,name,image,replicas,generation,state,provider,http_port,readiness_path)
                     VALUES ($1,$2,$3,$4,$5,1,1,$6,$7,$8)").await.map_err(sql_error)?,
                    &[&project.0, &app, &name, &spec.image, &spec.replicas, &provider,
                      &spec.http.as_ref().map(|http| http.port), &spec.http.as_ref().map(|http| http.readiness_path.as_str())],
                ).await.map_err(sql_error)?;
                (app, 1, [operation, event])
            }
            Change::Update {
                app,
                expected,
                spec,
            } => {
                let generation = next_generation(&tx, &project, app, expected).await?;
                if tx
                    .execute_cached(
                        "UPDATE apps SET generation=$3, image=$4, replicas=$5, state=1,
                        http_port=COALESCE($6::integer,http_port), readiness_path=COALESCE($7,readiness_path)
                     WHERE project=$1 AND id=$2 AND ($6::integer IS NULL OR provider=$8)",
                        &[
                            &project.0,
                            &app,
                            &generation,
                            &spec.image,
                            &spec.replicas,
                            &spec.http.as_ref().map(|http| http.port),
                            &spec.http.as_ref().map(|http| http.readiness_path.as_str()),
                            &self.private_http_provider,
                        ],
                    )
                    .await.map_err(sql_error)?
                    == 0
                {
                    return Err(w::FailureCode::OfferingUnavailable.into());
                }
                (app, generation, snowflake::reserve(&tx).await?)
            }
            Change::Delete { app, expected } => {
                let generation = next_generation(&tx, &project, app, expected).await?;
                tx.execute_cached(
                    "UPDATE apps SET generation=$3, state=1 WHERE project=$1 AND id=$2",
                    &[&project.0, &app, &generation],
                )
                .await
                .map_err(sql_error)?;
                (app, generation, snowflake::reserve(&tx).await?)
            }
        };
        let operation = insert_operation(
            &tx,
            NewOperation {
                project: project.0,
                app,
                actor: principal,
                action,
                generation,
                ids,
                traceparent: None,
            },
        )
        .await?;
        tx.execute(
            &tx.prepare_cached(
                "WITH receipt AS (
                    INSERT INTO idempotency VALUES ($1,$2,$3,$4,$5,$6)
                 )
                 INSERT INTO audit (project,actor,action,operation) VALUES ($1,$2,$3,$6)",
            )
            .await
            .map_err(sql_error)?,
            &[
                &project.0,
                &principal,
                &action,
                &key.value(),
                &intent,
                &operation,
            ],
        )
        .await
        .map_err(sql_error)?;
        tx.commit().await.map_err(sql_error)?;
        Ok(domain::receipt(app, operation))
    }

    async fn app(&self, actor: &Actor, project: Project, app: App) -> Result<w::App> {
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        self.authorize_app_read(&tx, actor, &project).await?;
        let row = tx
            .query_opt_cached(
                "SELECT id,name,image,replicas,http_port,readiness_path,generation,observed_generation,state
                 FROM apps WHERE project=$1 AND id=$2",
                &[&project.0, &app.0],
            )
            .await
            .map_err(sql_error)?
            .ok_or(w::FailureCode::NotFound)?;
        app_from_row(project, &row)
    }

    async fn apps(
        &self,
        actor: &Actor,
        project: Project,
        after: i64,
        size: u32,
    ) -> Result<w::AppPage> {
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        self.authorize_app_read(&tx, actor, &project).await?;
        let rows = tx.query(
            &tx.prepare_cached("SELECT id,name,image,replicas,http_port,readiness_path,generation,observed_generation,state
                 FROM apps WHERE project=$1 AND id>$2 AND state<>$3 ORDER BY id LIMIT $4").await.map_err(sql_error)?,
            &[&project.0, &after, &i32::from(w::ResourceState::Deleted), &(i64::from(size) + 1)],
        ).await.map_err(sql_error)?;
        let limit = size as usize;
        let apps = rows
            .iter()
            .take(limit)
            .map(|row| app_from_row(project, row))
            .collect::<Result<Vec<_>>>()?;
        let next_cursor = if rows.len() > limit {
            apps.last()
                .and_then(|app| app.id.as_ref())
                .map(|id| id.value.clone())
        } else {
            None
        };
        Ok(w::AppPage { apps, next_cursor })
    }

    async fn operation(
        &self,
        actor: &Actor,
        project: Project,
        id: Operation,
    ) -> Result<w::Operation> {
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        let principal = Self::bind_actor(&tx, actor, "apps.read", Some(&project))
            .await?
            .ok_or(w::FailureCode::Forbidden)?;
        tx.query_opt_cached(
            "SELECT id FROM projects WHERE id=$1 FOR SHARE",
            &[&project.0],
        )
        .await
        .map_err(sql_error)?;
        self.authorize(&tx, principal, &project, "apps.read")
            .await?;
        let row = tx
            .query_opt_cached(
                "SELECT app, state, attempts, failure FROM operations WHERE project=$1 AND id=$2",
                &[&project.0, &id.0],
            )
            .await
            .map_err(sql_error)?
            .ok_or(w::FailureCode::NotFound)?;
        operation_view(&row, row.try_get("app").map_err(sql_error)?, id.0)
    }

    async fn events(
        &self,
        actor: &Actor,
        project: Project,
        id: Operation,
        after: u32,
    ) -> Result<w::EventPage> {
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let mut builder = db.build_transaction();
        builder = builder.isolation_level(tokio_postgres::IsolationLevel::RepeatableRead);
        let tx = builder.start().await.map_err(sql_error)?;
        let principal = Self::bind_actor(&tx, actor, "apps.read", Some(&project))
            .await?
            .ok_or(w::FailureCode::Forbidden)?;
        self.authorize(&tx, principal, &project, "apps.read")
            .await?;
        let info = tx.query_opt_cached(
            "SELECT o.app, o.state, (SELECT max(cursor) FROM outbox e WHERE e.project=o.project AND e.operation=o.id) AS latest
             FROM operations o WHERE o.project=$1 AND o.id=$2",
            &[&project.0, &id.0],
        ).await.map_err(sql_error)?.ok_or(w::FailureCode::NotFound)?;
        let latest = nonnegative(info.try_get::<_, i32>("latest").map_err(sql_error)?)?;
        if after > latest {
            return Err(w::FailureCode::CursorInvalid.into());
        }
        let rows = tx
            .query_cached(
                "SELECT event_id,cursor,state,attempts,failure FROM outbox
             WHERE project=$1 AND operation=$2 AND cursor>$3 ORDER BY cursor LIMIT 32",
                &[
                    &project.0,
                    &id.0,
                    &i32::try_from(after).map_err(|_| w::FailureCode::CursorInvalid)?,
                ],
            )
            .await
            .map_err(sql_error)?;
        let app = info.try_get("app").map_err(sql_error)?;
        let events = rows
            .iter()
            .map(|row| {
                Ok(w::OperationEvent {
                    event_id: row
                        .try_get::<_, i64>("event_id")
                        .map_err(sql_error)?
                        .to_string(),
                    cursor: nonnegative(row.try_get::<_, i32>("cursor").map_err(sql_error)?)?,
                    operation: Some(operation_view(row, app, id.0)?),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let cursor = events.last().map_or(after, |event| event.cursor);
        Ok(w::EventPage {
            events,
            cursor,
            terminal: cursor == latest
                && domain::terminal(info.try_get("state").map_err(sql_error)?),
        })
    }
}

async fn create_operation(
    tx: &deadpool_postgres::Transaction<'_>,
    project: i64,
    app: i64,
    actor: i64,
    action: &str,
    generation: i64,
    traceparent: Option<&str>,
) -> Result<i64> {
    let ids = snowflake::reserve(tx).await?;
    insert_operation(
        tx,
        NewOperation {
            project,
            app,
            actor,
            action,
            generation,
            ids,
            traceparent,
        },
    )
    .await
}

struct NewOperation<'a> {
    project: i64,
    app: i64,
    actor: i64,
    action: &'a str,
    generation: i64,
    ids: [i64; 2],
    traceparent: Option<&'a str>,
}

async fn insert_operation(
    tx: &deadpool_postgres::Transaction<'_>,
    NewOperation {
        project,
        app,
        actor,
        action,
        generation,
        ids: [operation, event],
        traceparent,
    }: NewOperation<'_>,
) -> Result<i64> {
    tx.execute(
        &tx.prepare_cached(
            "WITH accepted AS (
                 INSERT INTO operations (project,id,app,actor,action,generation,traceparent)
                 VALUES ($1,$2,$3,$4,$5,$6,$8)
                 RETURNING project,id,state,attempts,failure
             )
             INSERT INTO outbox (project,operation,cursor,event_id,state,attempts,failure)
             SELECT project,id,1,$7,state,attempts,failure FROM accepted",
        )
        .await
        .map_err(sql_error)?,
        &[
            &project,
            &operation,
            &app,
            &actor,
            &action,
            &generation,
            &event,
            &traceparent,
        ],
    )
    .await
    .map_err(sql_error)?;
    Ok(operation)
}

async fn append_event(
    db: &deadpool_postgres::Transaction<'_>,
    project: i64,
    operation: i64,
) -> Result<()> {
    let event = snowflake::next(db).await?;
    db.execute(
        &db.prepare_cached("INSERT INTO outbox (project,operation,cursor,event_id,state,attempts,failure)
         SELECT o.project,o.id,COALESCE((SELECT max(cursor) FROM outbox WHERE project=$1 AND operation=$2),0)+1,
             $3,o.state,o.attempts,o.failure FROM operations o WHERE o.project=$1 AND o.id=$2").await.map_err(sql_error)?,
        &[&project, &operation, &event],
    ).await.map_err(sql_error)?;
    Ok(())
}

async fn next_generation(
    db: &deadpool_postgres::Transaction<'_>,
    project: &Project,
    app: i64,
    expected: i64,
) -> Result<i64> {
    let row = db
        .query_opt_cached(
            "SELECT generation, state FROM apps WHERE project=$1 AND id=$2 FOR UPDATE",
            &[&project.0, &app],
        )
        .await
        .map_err(sql_error)?
        .ok_or(w::FailureCode::NotFound)?;
    let state: i32 = row.try_get("state").map_err(sql_error)?;
    if state == i32::from(w::ResourceState::Deleted) {
        return Err(w::FailureCode::NotFound.into());
    }
    let generation: i64 = row.try_get("generation").map_err(sql_error)?;
    if generation != expected {
        return Err(w::FailureCode::StaleGeneration.into());
    }
    if matches!(
        w::ResourceState::try_from(state),
        Ok(w::ResourceState::Pending | w::ResourceState::OutcomeUnknown)
    ) {
        return Err(w::FailureCode::Busy.into());
    }
    if generation == i64::from(u32::MAX) {
        return Err(w::FailureCode::Busy.into());
    }
    Ok(generation + 1)
}

fn app_http(row: &Row) -> Result<Option<(u32, String)>> {
    match (
        row.try_get::<_, Option<i32>>("http_port")
            .map_err(sql_error)?,
        row.try_get::<_, Option<String>>("readiness_path")
            .map_err(sql_error)?,
    ) {
        (None, None) => Ok(None),
        (Some(port), Some(path)) if provider::validate_http(port.cast_unsigned(), &path) => {
            Ok(Some((port.cast_unsigned(), path)))
        }
        _ => Err(w::FailureCode::Unavailable.into()),
    }
}

fn nonnegative(value: impl TryInto<u32>) -> Result<u32> {
    value
        .try_into()
        .map_err(|_| w::FailureCode::Unavailable.into())
}

fn operation_view(row: &Row, app: i64, operation: i64) -> Result<w::Operation> {
    Ok(w::Operation {
        receipt: Some(domain::receipt(app, operation)),
        state: row.try_get("state").map_err(sql_error)?,
        attempts: nonnegative(row.try_get::<_, i32>("attempts").map_err(sql_error)?)?,
        failure: row
            .try_get::<_, Option<i32>>("failure")
            .map_err(sql_error)?
            .map(|code| w::Failure { code, field: None }),
    })
}

impl PostgresStore {
    pub async fn set_project_display(
        &self,
        project: Project,
        name: &str,
        icon: &str,
    ) -> anyhow::Result<()> {
        let name = name.trim();
        anyhow::ensure!(
            (1..=80).contains(&name.chars().count()) && !name.chars().any(char::is_control),
            "project name must contain 1–80 printable characters"
        );
        anyhow::ensure!(
            matches!(
                icon,
                "grid" | "cube" | "globe" | "rocket" | "database" | "lab"
            ),
            "project icon must be grid, cube, globe, rocket, database or lab"
        );
        let db = self.pool.get().await?;
        let changed = db
            .execute(
                "UPDATE projects SET name=$2, icon=$3 WHERE id=$1",
                &[&project.0, &name, &icon],
            )
            .await?;
        anyhow::ensure!(changed == 1, "project not found");
        Ok(())
    }

    pub async fn bootstrap_project(
        &self,
        issuer: &str,
        subject: &str,
        quota: i32,
    ) -> anyhow::Result<i64> {
        anyhow::ensure!(
            !issuer.is_empty() && (1..=256).contains(&subject.len()),
            "invalid identity"
        );
        anyhow::ensure!((1..=10_000).contains(&quota), "invalid project or quota");
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        lock_identity_writes(&tx).await?;
        let organization = snowflake::next(&tx).await?;
        let project = snowflake::next(&tx).await?;
        tx.execute("INSERT INTO organizations VALUES ($1)", &[&organization])
            .await?;
        tx.execute(
            "INSERT INTO projects (id,organization,quota) VALUES ($1,$2,$3)",
            &[&project, &organization, &quota],
        )
        .await?;
        let principal = if let Some(row) = tx
            .query_opt(
                "SELECT principal FROM identities WHERE issuer=$1 AND subject=$2",
                &[&issuer, &subject],
            )
            .await?
        {
            row.try_get(0)?
        } else {
            let principal = snowflake::next(&tx).await?;
            tx.execute(
                "INSERT INTO principals VALUES ($1,'service')",
                &[&principal],
            )
            .await?;
            tx.execute(
                "INSERT INTO identities VALUES ($1,$2,$3)",
                &[&issuer, &subject, &principal],
            )
            .await?;
            principal
        };
        tx.execute(
            "INSERT INTO project_roles (project,principal,role) VALUES ($1,$2,'deployer')",
            &[&project, &principal],
        )
        .await?;
        tx.execute(
            "INSERT INTO audit (project,actor,action) VALUES ($1,$2,'iam.bootstrap')",
            &[&project, &principal],
        )
        .await?;
        tx.commit().await?;
        Ok(project)
    }
}

async fn lock_identity_writes(tx: &tokio_postgres::Transaction<'_>) -> Result<()> {
    tx.batch_execute("SELECT pg_advisory_xact_lock(3940505264)")
        .await
        .map_err(sql_error)?;
    Ok(())
}

fn app_from_row(project: Project, row: &tokio_postgres::Row) -> Result<w::App> {
    Ok(w::App {
        id: Some(App(row.try_get("id").map_err(sql_error)?).wire()),
        project: Some(project.wire()),
        name: row.try_get("name").map_err(sql_error)?,
        image: row.try_get("image").map_err(sql_error)?,
        replicas: nonnegative(row.try_get::<_, i32>("replicas").map_err(sql_error)?)?,
        http: app_http(row)?.map(|(port, readiness_path)| w::AppHttp {
            port,
            readiness_path,
        }),
        generation: nonnegative(row.try_get::<_, i64>("generation").map_err(sql_error)?)?,
        observed_generation: nonnegative(
            row.try_get::<_, i64>("observed_generation")
                .map_err(sql_error)?,
        )?,
        state: row.try_get("state").map_err(sql_error)?,
    })
}

#[async_trait::async_trait]
impl HealthStore for PostgresStore {
    async fn healthy(&self) -> Result<()> {
        self.pool
            .get()
            .await
            .map_err(pool_error)?
            .query_one("SELECT 1", &[])
            .await
            .map_err(sql_error)?;
        Ok(())
    }
}

#[cfg(feature = "test-support")]
pub mod test_support {
    pub use super::snowflake::{next, reserve};
    use super::*;
    pub async fn bind_actor(
        tx: &deadpool_postgres::Transaction<'_>,
        actor: &Actor,
        action: &str,
        project: Option<&Project>,
    ) -> Result<Option<i64>> {
        PostgresStore::bind_actor(tx, actor, action, project).await
    }
}

impl spitzli_storage::AccountStore for PostgresStore {}
impl spitzli_storage::LogAccessStore for PostgresStore {}
impl spitzli_storage::CoreStore for PostgresStore {}
impl spitzli_storage::InstallationStore for installation_config::InstallationConfig {}

pub mod plugin_deliveries;
