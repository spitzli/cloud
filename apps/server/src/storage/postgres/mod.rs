use std::{sync::Arc, time::Duration};

use deadpool_postgres::{Manager, Pool, Runtime};
use iam::{Evaluator, Role};
use tokio_postgres::{GenericClient, NoTls, Row};
use wire::cloud as w;

use crate::{
    domain::{self, App, Change, Error, Key, Operation, Project, Result},
    identity::Actor,
};

use super::ControlStore;

mod extensions;
mod identity_links;
mod migrations;
mod queue;
#[cfg(test)]
mod rls_tests;
mod snowflake;

pub use extensions::{ExtensionBinding, ExtensionChange, ProviderBinding, ProviderState};
pub use queue::PostgresJobStore;

impl From<tokio_postgres::Error> for Error {
    fn from(error: tokio_postgres::Error) -> Self {
        tracing::warn!(
            sqlstate = error.code().map(tokio_postgres::error::SqlState::code),
            "database request failed"
        );
        w::FailureCode::Unavailable.into()
    }
}

impl From<deadpool_postgres::PoolError> for Error {
    fn from(_: deadpool_postgres::PoolError) -> Self {
        w::FailureCode::Unavailable.into()
    }
}

#[derive(Clone)]
pub struct PostgresStore {
    pool: Pool,
    iam: Arc<Evaluator>,
    offering: Option<String>,
    max_replicas: u32,
}

pub(super) fn open_pool(dsn: &str) -> anyhow::Result<Pool> {
    let config: tokio_postgres::Config = dsn.parse()?;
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
    Ok(Pool::builder(Manager::new(config, NoTls))
        .runtime(Runtime::Tokio1)
        .wait_timeout(Some(Duration::from_secs(2)))
        .create_timeout(Some(Duration::from_secs(2)))
        .max_size(8)
        .build()?)
}

pub async fn migrate(dsn: &str) -> anyhow::Result<()> {
    migrations::run(&open_pool(dsn)?).await
}

async fn runtime_pool(dsn: &str, required: &str, excluded: &str) -> anyhow::Result<Pool> {
    let pool = open_pool(dsn)?;
    let db = pool.get().await?;
    let valid: bool = db.query_one(
        "SELECT current_user = session_user AND NOT (rolsuper OR rolbypassrls OR rolcreaterole)
          AND pg_has_role(current_user, $1::name, 'USAGE')
          AND NOT pg_has_role(current_user, $2::name, 'MEMBER')
          AND NOT pg_has_role(current_user, (SELECT datdba FROM pg_database WHERE datname=current_database()), 'MEMBER')
          AND NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname='public' AND c.relrowsecurity AND pg_has_role(current_user,c.relowner,'MEMBER'))
          AND row_security_active(to_regclass('public.apps'))
         FROM pg_roles WHERE rolname=current_user",
        &[&required, &excluded],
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
        Self::new(
            runtime_pool(dsn, "spitzli_api", "spitzli_worker").await?,
            offering,
        )
    }

    pub async fn open_admin(dsn: &str) -> anyhow::Result<Self> {
        let pool = open_pool(dsn)?;
        migrations::run(&pool).await?;
        Self::new(pool, None)
    }

    fn new(pool: Pool, offering: Option<String>) -> anyhow::Result<Self> {
        Ok(Self {
            pool,
            iam: Arc::new(Evaluator::new()?),
            offering,
            max_replicas: provider::MAX_REPLICAS,
        })
    }

    pub fn with_replica_limit(mut self, max_replicas: u32) -> Self {
        self.max_replicas = max_replicas;
        self
    }

    #[cfg(test)]
    pub(crate) fn test_pool(&self) -> &Pool {
        &self.pool
    }

    #[cfg(test)]
    pub(crate) async fn allocate_test_id(tx: &tokio_postgres::Transaction<'_>) -> Result<i64> {
        snowflake::next(tx).await
    }

    pub async fn healthy(&self) -> Result<()> {
        self.pool.get().await?.query_one("SELECT 1", &[]).await?;
        Ok(())
    }

    async fn bind_actor(
        db: &tokio_postgres::Transaction<'_>,
        actor: &Actor,
        action: &str,
        project: Option<&Project>,
    ) -> Result<Option<i64>> {
        actor.require_active()?;
        if !actor.permits(action) {
            return Err(w::FailureCode::Forbidden.into());
        }
        db.query_one(
            "SELECT set_config('cloud.issuer',$1,true), set_config('cloud.subject',$2,true),
                    set_config('cloud.project',$3,true)",
            &[&actor.issuer, &actor.subject, &project_setting(project)],
        )
        .await?;
        db.query_opt(
            "SELECT principal, set_config('cloud.principal', principal::text, true)
                 FROM identities WHERE issuer=$1 AND subject=$2",
            &[&actor.issuer, &actor.subject],
        )
        .await?
        .map(|row| row.try_get(0).map_err(Error::from))
        .transpose()
    }

    async fn authorize(
        &self,
        db: &impl GenericClient,
        principal: i64,
        project: &Project,
        action: &str,
    ) -> Result<()> {
        let rows = db
            .query(
                "SELECT r.role FROM project_roles r JOIN projects p ON p.id=r.project
             WHERE r.project=$1 AND (r.principal=$2 OR EXISTS (
                 SELECT 1 FROM teams t JOIN members m ON m.team=t.id
                 WHERE t.id=r.team AND t.organization=p.organization AND m.principal=$2
             ))",
                &[&project.0, &principal],
            )
            .await?;
        let roles = rows
            .iter()
            .map(|row| {
                let role: &str = row.try_get(0)?;
                Role::from_database(role).ok_or_else(|| Error::from(w::FailureCode::Forbidden))
            })
            .collect::<Result<Vec<_>>>()?;
        if self.iam.allows(principal, action, project.0, &roles) {
            Ok(())
        } else {
            Err(w::FailureCode::Forbidden.into())
        }
    }
}

fn project_setting(project: Option<&Project>) -> String {
    project
        .map(|project| project.0.to_string())
        .unwrap_or_default()
}

async fn bind_project(
    db: &tokio_postgres::Transaction<'_>,
    project: Option<&Project>,
) -> Result<()> {
    db.query_one(
        "SELECT set_config('cloud.project',$1,true)",
        &[&project_setting(project)],
    )
    .await?;
    Ok(())
}

#[async_trait::async_trait]
impl ControlStore for PostgresStore {
    async fn discover(&self, actor: &Actor, action: &str) -> Result<bool> {
        actor.require_active()?;
        if !actor.permits(action) || (action == "apps.create" && self.offering.is_none()) {
            return Ok(false);
        }
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let Some(principal) = Self::bind_actor(&tx, actor, action, None).await? else {
            return Ok(false);
        };
        let mut after = 0_i64;
        loop {
            let projects = tx
                .query(
                    "SELECT DISTINCT r.project FROM project_roles r
                 LEFT JOIN members m ON m.team=r.team AND m.principal=$1
                 WHERE (r.principal=$1 OR m.principal IS NOT NULL) AND r.project>$2
                 ORDER BY r.project LIMIT 32",
                    &[&principal, &after],
                )
                .await?;
            for row in &projects {
                let project = Project(row.try_get(0)?);
                bind_project(&tx, Some(&project)).await?;
                match self.authorize(&*tx, principal, &project, action).await {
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
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let action = change.action();
        let principal = Self::bind_actor(&tx, actor, action, Some(&project))
            .await?
            .ok_or(w::FailureCode::Forbidden)?;
        tx.query_opt(
            "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
            &[&project.0],
        )
        .await?
        .ok_or(w::FailureCode::Forbidden)?;
        self.authorize(&*tx, principal, &project, action).await?;
        if let Some(row) = tx
            .query_opt(
                "SELECT k.intent, k.operation, o.app FROM idempotency k
             JOIN operations o ON (o.project, o.id)=(k.project, k.operation)
             WHERE k.project=$1 AND k.actor=$2 AND k.action=$3 AND k.key=$4",
                &[&project.0, &principal, &action, &key.value()],
            )
            .await?
        {
            let previous: &[u8] = row.try_get("intent")?;
            if previous != intent {
                return Err(w::FailureCode::IdempotencyConflict.into());
            }
            return Ok(domain::receipt(
                row.try_get("app")?,
                row.try_get("operation")?,
            ));
        }

        if let Change::Create { spec, .. } | Change::Update { spec, .. } = &change
            && u32::try_from(spec.replicas).is_ok_and(|replicas| replicas > self.max_replicas)
        {
            return Err(Error::invalid("replicas"));
        }

        let (app, generation) = match change {
            Change::Create { name, spec } => {
                let provider = self
                    .offering
                    .as_ref()
                    .ok_or(w::FailureCode::OfferingUnavailable)?;
                if tx
                    .execute(
                        "UPDATE projects SET reserved=reserved+1 WHERE id=$1 AND reserved<quota",
                        &[&project.0],
                    )
                    .await?
                    == 0
                {
                    return Err(w::FailureCode::QuotaExhausted.into());
                }
                let app = snowflake::next(&tx).await?;
                tx.execute(
                    "INSERT INTO apps (project,id,name,image,replicas,generation,state,provider) VALUES ($1,$2,$3,$4,$5,1,1,$6)",
                    &[&project.0, &app, &name, &spec.image, &spec.replicas, &provider],
                ).await?;
                (app, 1)
            }
            Change::Update {
                app,
                expected,
                spec,
            } => {
                let generation = next_generation(&*tx, &project, app, expected).await?;
                tx.execute(
                    "UPDATE apps SET generation=$3, image=$4, replicas=$5, state=1 WHERE project=$1 AND id=$2",
                    &[&project.0, &app, &generation, &spec.image, &spec.replicas],
                ).await?;
                (app, generation)
            }
            Change::Delete { app, expected } => {
                let generation = next_generation(&*tx, &project, app, expected).await?;
                tx.execute(
                    "UPDATE apps SET generation=$3, state=1 WHERE project=$1 AND id=$2",
                    &[&project.0, &app, &generation],
                )
                .await?;
                (app, generation)
            }
        };
        let operation = snowflake::next(&tx).await?;
        tx.execute("INSERT INTO operations (project,id,app,actor,action,generation) VALUES ($1,$2,$3,$4,$5,$6)",
            &[&project.0, &operation, &app, &principal, &action, &generation]).await?;
        tx.execute(
            "INSERT INTO idempotency VALUES ($1,$2,$3,$4,$5,$6)",
            &[
                &project.0,
                &principal,
                &action,
                &key.value(),
                &intent,
                &operation,
            ],
        )
        .await?;
        tx.execute(
            "INSERT INTO audit (project,actor,action,operation) VALUES ($1,$2,$3,$4)",
            &[&project.0, &principal, &action, &operation],
        )
        .await?;
        append_event(&tx, project.0, operation).await?;
        tx.commit().await?;
        Ok(domain::receipt(app, operation))
    }

    async fn app(&self, actor: &Actor, project: Project, app: App) -> Result<w::App> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let principal = Self::bind_actor(&tx, actor, "apps.read", Some(&project))
            .await?
            .ok_or(w::FailureCode::Forbidden)?;
        tx.query_opt(
            "SELECT id FROM projects WHERE id=$1 FOR SHARE",
            &[&project.0],
        )
        .await?;
        self.authorize(&*tx, principal, &project, "apps.read")
            .await?;
        let row = tx
            .query_opt(
                "SELECT * FROM apps WHERE project=$1 AND id=$2",
                &[&project.0, &app.0],
            )
            .await?
            .ok_or(w::FailureCode::NotFound)?;
        Ok(w::App {
            id: Some(app.wire()),
            project: Some(project.wire()),
            name: row.try_get("name")?,
            image: row.try_get("image")?,
            replicas: nonnegative(row.try_get::<_, i32>("replicas")?)?,
            generation: nonnegative(row.try_get::<_, i64>("generation")?)?,
            observed_generation: nonnegative(row.try_get::<_, i64>("observed_generation")?)?,
            state: row.try_get("state")?,
        })
    }

    async fn operation(
        &self,
        actor: &Actor,
        project: Project,
        id: Operation,
    ) -> Result<w::Operation> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let principal = Self::bind_actor(&tx, actor, "apps.read", Some(&project))
            .await?
            .ok_or(w::FailureCode::Forbidden)?;
        tx.query_opt(
            "SELECT id FROM projects WHERE id=$1 FOR SHARE",
            &[&project.0],
        )
        .await?;
        self.authorize(&*tx, principal, &project, "apps.read")
            .await?;
        let row = tx
            .query_opt(
                "SELECT app, state, attempts, failure FROM operations WHERE project=$1 AND id=$2",
                &[&project.0, &id.0],
            )
            .await?
            .ok_or(w::FailureCode::NotFound)?;
        operation_view(&row, row.try_get("app")?, id.0)
    }

    async fn events(
        &self,
        actor: &Actor,
        project: Project,
        id: Operation,
        after: u32,
    ) -> Result<w::EventPage> {
        let mut db = self.pool.get().await?;
        let mut builder = db.build_transaction();
        builder = builder
            .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
            .read_only(true);
        let tx = builder.start().await?;
        let principal = Self::bind_actor(&tx, actor, "apps.read", Some(&project))
            .await?
            .ok_or(w::FailureCode::Forbidden)?;
        self.authorize(&*tx, principal, &project, "apps.read")
            .await?;
        let info = tx.query_opt(
            "SELECT o.app, o.state, (SELECT max(cursor) FROM outbox e WHERE e.project=o.project AND e.operation=o.id) AS latest
             FROM operations o WHERE o.project=$1 AND o.id=$2",
            &[&project.0, &id.0],
        ).await?.ok_or(w::FailureCode::NotFound)?;
        let latest = nonnegative(info.try_get::<_, i32>("latest")?)?;
        if after > latest {
            return Err(w::FailureCode::CursorInvalid.into());
        }
        let rows = tx.query(
            "SELECT * FROM outbox WHERE project=$1 AND operation=$2 AND cursor>$3 ORDER BY cursor LIMIT 32",
            &[&project.0, &id.0, &i32::try_from(after).map_err(|_| w::FailureCode::CursorInvalid)?],
        ).await?;
        let app = info.try_get("app")?;
        let events = rows
            .iter()
            .map(|row| {
                Ok(w::OperationEvent {
                    event_id: row.try_get::<_, i64>("event_id")?.to_string(),
                    cursor: nonnegative(row.try_get::<_, i32>("cursor")?)?,
                    operation: Some(operation_view(row, app, id.0)?),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let cursor = events.last().map_or(after, |event| event.cursor);
        Ok(w::EventPage {
            events,
            cursor,
            terminal: cursor == latest && domain::terminal(info.try_get("state")?),
        })
    }
}

async fn append_event(
    db: &deadpool_postgres::Transaction<'_>,
    project: i64,
    operation: i64,
) -> Result<()> {
    let event = snowflake::next(db).await?;
    db.execute(
        "INSERT INTO outbox (project,operation,cursor,event_id,state,attempts,failure)
         SELECT o.project,o.id,COALESCE((SELECT max(cursor) FROM outbox WHERE project=$1 AND operation=$2),0)+1,
             $3,o.state,o.attempts,o.failure FROM operations o WHERE o.project=$1 AND o.id=$2",
        &[&project, &operation, &event],
    ).await?;
    Ok(())
}

async fn next_generation(
    db: &impl GenericClient,
    project: &Project,
    app: i64,
    expected: i64,
) -> Result<i64> {
    let row = db
        .query_opt(
            "SELECT generation, state FROM apps WHERE project=$1 AND id=$2 FOR UPDATE",
            &[&project.0, &app],
        )
        .await?
        .ok_or(w::FailureCode::NotFound)?;
    let state: i32 = row.try_get("state")?;
    if state == i32::from(w::ResourceState::Deleted) {
        return Err(w::FailureCode::NotFound.into());
    }
    let generation: i64 = row.try_get("generation")?;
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

fn nonnegative(value: impl TryInto<u32>) -> Result<u32> {
    value
        .try_into()
        .map_err(|_| w::FailureCode::Unavailable.into())
}

fn operation_view(row: &Row, app: i64, operation: i64) -> Result<w::Operation> {
    Ok(w::Operation {
        receipt: Some(domain::receipt(app, operation)),
        state: row.try_get("state")?,
        attempts: nonnegative(row.try_get::<_, i32>("attempts")?)?,
        failure: row
            .try_get::<_, Option<i32>>("failure")?
            .map(|code| w::Failure { code, field: None }),
    })
}

impl PostgresStore {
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
        tx.batch_execute("SELECT pg_advisory_xact_lock(3940505264)")
            .await?;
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
