use std::{collections::HashSet, time::Duration};

use deadpool_postgres::{Manager, Pool, Runtime};
use provider::{Call, Error, Provider};
use tokio::task::JoinSet;
use tokio_postgres::{NoTls, Row};
use wire::hosting::{
    Allocation, AllocationState, Capabilities, ConfigStatus, HostingConfig, Observation,
    ResourceRef,
};

use crate::engine::{Container, Engine};

const MAX_REPLICAS: u32 = 1;
const MAX_PULLS: usize = 2;
const PULL_RETRY_SECONDS: f64 = 5.0;

#[derive(Clone)]
pub struct Docker {
    pool: Pool,
    engine: Engine,
    instance: String,
    repository: String,
}

struct Job {
    resource: i64,
    operation: i64,
    generation: u32,
    image: String,
    delete: bool,
    state: AllocationState,
}

#[derive(Default)]
struct Pulls {
    images: HashSet<String>,
    tasks: JoinSet<String>,
}

impl Pulls {
    fn reap(&mut self) {
        while let Some(result) = self.tasks.try_join_next() {
            match result {
                Ok(image) => {
                    self.images.remove(&image);
                }
                Err(error) => {
                    self.tasks.abort_all();
                    self.images.clear();
                    tracing::warn!(%error, "Docker image pull task stopped unexpectedly");
                }
            }
        }
    }

    fn can_start(&self, image: &str) -> bool {
        self.tasks.len() < MAX_PULLS && !self.images.contains(image)
    }

    fn start(&mut self, engine: Engine, image: String) {
        self.images.insert(image.clone());
        self.tasks.spawn(async move {
            if let Err(error) = engine.pull_image(&image).await {
                tracing::warn!(%error, "Docker could not stage a pinned image");
            }
            image
        });
    }
}

impl Job {
    fn from_row(row: Row) -> Result<Self, Error> {
        let generation: i64 = row.try_get("generation").map_err(|_| Error::Unavailable)?;
        Ok(Self {
            resource: row.try_get("resource").map_err(|_| Error::Unavailable)?,
            operation: row.try_get("operation").map_err(|_| Error::Unavailable)?,
            generation: generation.try_into().map_err(|_| Error::Unavailable)?,
            image: row.try_get("image").map_err(|_| Error::Unavailable)?,
            delete: row.try_get("want_delete").map_err(|_| Error::Unavailable)?,
            state: AllocationState::try_from(
                row.try_get::<_, i32>("state")
                    .map_err(|_| Error::Unavailable)?,
            )
            .map_err(|_| Error::Unavailable)?,
        })
    }

    fn owns(&self, container: &Container) -> bool {
        container.generation == self.generation && container.operation == self.operation
    }
}

impl Docker {
    pub async fn open(
        dsn: &str,
        socket: &str,
        instance: String,
        repository: String,
    ) -> anyhow::Result<Self> {
        let config: tokio_postgres::Config = dsn.parse()?;
        anyhow::ensure!(
            !config.get_hosts().is_empty()
                && config.get_hosts().iter().all(|host| match host {
                    tokio_postgres::config::Host::Tcp(host) => host
                        .parse::<std::net::IpAddr>()
                        .is_ok_and(|ip| ip.is_loopback()),
                    tokio_postgres::config::Host::Unix(_) => true,
                }),
            "Docker provider database requires a local connection"
        );
        anyhow::ensure!(
            (1..=64).contains(&instance.len())
                && instance
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')),
            "invalid Docker provider instance"
        );
        anyhow::ensure!(
            !repository.contains('@')
                && provider::validate_image(&format!("{repository}@sha256:{}", "0".repeat(64))),
            "configure one Docker image repository without a digest"
        );
        let engine = Engine::new(socket, instance.clone())?;
        engine.ping().await?;
        let pool = Pool::builder(Manager::new(config, NoTls))
            .runtime(Runtime::Tokio1)
            .wait_timeout(Some(Duration::from_secs(2)))
            .max_size(4)
            .build()?;
        let mut connection = pool.get().await?;
        let tx = connection.transaction().await?;
        tx.batch_execute(
            "SELECT pg_advisory_xact_lock(3940505266);
             CREATE TABLE IF NOT EXISTS docker_provider_instance (
                 singleton boolean PRIMARY KEY CHECK (singleton), instance text NOT NULL
             );
             CREATE TABLE IF NOT EXISTS docker_allocations (
                 resource bigint PRIMARY KEY CHECK (resource>0), operation bigint NOT NULL CHECK (operation>0),
                 generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 4294967295),
                 image text NOT NULL, want_delete boolean NOT NULL,
                 state integer NOT NULL CHECK (state IN (1, 2, 4, 5)), due timestamptz NOT NULL DEFAULT now()
             );
             CREATE INDEX IF NOT EXISTS docker_allocations_due ON docker_allocations (due, resource) WHERE state=5;",
        ).await?;
        tx.execute(
            "INSERT INTO docker_provider_instance VALUES (true,$1) ON CONFLICT DO NOTHING",
            &[&instance],
        )
        .await?;
        let stored: String = tx
            .query_one("SELECT instance FROM docker_provider_instance", &[])
            .await?
            .try_get(0)?;
        anyhow::ensure!(
            stored == instance,
            "Docker provider database belongs to another instance"
        );
        tx.commit().await?;
        Ok(Self {
            pool,
            engine,
            instance,
            repository,
        })
    }

    fn allows_image(&self, image: &str) -> bool {
        image
            .split_once('@')
            .is_some_and(|(repository, _)| repository == self.repository)
            && provider::validate_image(image)
    }

    fn observation(&self, job: &Job, state: AllocationState) -> Observation {
        Observation {
            state: state.into(),
            generation: job.generation,
            external_ref: Some(self.engine.name(job.resource)),
            operation: None,
        }
    }

    async fn submit(&self, input: Allocation, delete: bool) -> Result<Observation, Error> {
        if input.http.is_some() {
            return Err(Error::Invalid);
        }
        let resource = wire::id::parse(&input.resource).ok_or(Error::Invalid)?;
        let operation = wire::id::parse(&input.operation).ok_or(Error::Invalid)?;
        if input.generation == 0
            || (!delete && (input.replicas != MAX_REPLICAS || !self.allows_image(&input.image)))
        {
            return Err(Error::Invalid);
        }
        let db = self.pool.get().await.map_err(|_| Error::Unavailable)?;
        let image = if delete { "" } else { &input.image };
        let row = db.query_opt(
            "INSERT INTO docker_allocations AS current (resource,operation,generation,image,want_delete,state)
             VALUES ($1,$2,$3,$4,$5,5)
             ON CONFLICT (resource) DO UPDATE SET operation=EXCLUDED.operation,
                generation=EXCLUDED.generation,image=EXCLUDED.image,want_delete=EXCLUDED.want_delete,
                state=5,due=clock_timestamp()
             WHERE current.generation<EXCLUDED.generation AND (NOT current.want_delete OR EXCLUDED.want_delete)
             RETURNING *",
            &[&resource, &operation, &i64::from(input.generation), &image, &delete],
        ).await.map_err(|_| Error::Unavailable)?;
        let job = match row {
            Some(row) => Job::from_row(row)?,
            None => Job::from_row(
                db.query_one(
                    "SELECT * FROM docker_allocations WHERE resource=$1",
                    &[&resource],
                )
                .await
                .map_err(|_| Error::Unavailable)?,
            )?,
        };
        if job.generation == input.generation
            && (job.operation != operation || job.image != image || job.delete != delete)
        {
            return Err(Error::Invalid);
        }
        self.observe_job(job).await
    }

    async fn job(&self, resource: i64) -> Result<Option<Job>, Error> {
        self.pool
            .get()
            .await
            .map_err(|_| Error::Unavailable)?
            .query_opt(
                "SELECT * FROM docker_allocations WHERE resource=$1",
                &[&resource],
            )
            .await
            .map_err(|_| Error::Unavailable)?
            .map(Job::from_row)
            .transpose()
    }

    async fn observe_job(&self, job: Job) -> Result<Observation, Error> {
        let state = match job.state {
            AllocationState::Ready => match self.engine.inspect(job.resource).await? {
                Some(container) if job.owns(&container) && container.ready => {
                    AllocationState::Ready
                }
                _ => AllocationState::Progressing,
            },
            AllocationState::Deleted if self.engine.inspect(job.resource).await?.is_some() => {
                AllocationState::Progressing
            }
            other => other,
        };
        Ok(self.observation(&job, state))
    }

    async fn apply(&self, job: &Job) -> Result<AllocationState, Error> {
        let current = self.engine.inspect(job.resource).await?;
        if let Some(container) = &current
            && (container.generation > job.generation
                || (container.generation == job.generation && !job.owns(container)))
        {
            return Err(Error::Invalid);
        }
        if job.delete {
            if let Some(container) = current {
                self.engine.remove(&container).await?;
            }
            return Ok(AllocationState::Deleted);
        }
        if let Some(container) = &current
            && job.owns(container)
        {
            if container.ready {
                return Ok(AllocationState::Ready);
            }
            if container.exited {
                return Err(Error::Invalid);
            }
        } else {
            if !self.engine.has_image(&job.image).await? {
                return Err(Error::Unavailable);
            }
            if let Some(container) = current {
                self.engine.remove(&container).await?;
            }
            self.engine
                .create(job.resource, job.operation, job.generation, &job.image)
                .await?;
        }
        let container = self
            .engine
            .inspect(job.resource)
            .await?
            .filter(|value| job.owns(value))
            .ok_or(Error::Unavailable)?;
        if !container.running {
            self.engine.start(&container).await?;
        }
        Ok(AllocationState::Progressing)
    }

    async fn next_due(&self) -> Result<Option<Job>, Error> {
        let db = self.pool.get().await.map_err(|_| Error::Unavailable)?;
        db.query_opt(
            "SELECT * FROM docker_allocations WHERE state=5 AND due<=now()
             ORDER BY due,resource LIMIT 1 FOR UPDATE SKIP LOCKED",
            &[],
        )
        .await
        .map_err(|_| Error::Unavailable)?
        .map(Job::from_row)
        .transpose()
    }

    async fn defer(&self, job: &Job, seconds: f64) -> Result<bool, Error> {
        let db = self.pool.get().await.map_err(|_| Error::Unavailable)?;
        let changed = db
            .execute(
                "UPDATE docker_allocations SET due=clock_timestamp()+make_interval(secs=>$4)
             WHERE resource=(
                SELECT resource FROM docker_allocations
                WHERE resource=$1 AND operation=$2 AND generation=$3 AND state=5 AND due<=now()
                FOR UPDATE SKIP LOCKED
             )",
                &[
                    &job.resource,
                    &job.operation,
                    &i64::from(job.generation),
                    &seconds,
                ],
            )
            .await
            .map_err(|_| Error::Unavailable)?;
        Ok(changed != 0)
    }

    async fn step(&self, pulls: &mut Pulls) -> Result<bool, Error> {
        let Some(candidate) = self.next_due().await? else {
            return Ok(false);
        };
        if !candidate.delete {
            match self.engine.has_image(&candidate.image).await {
                Ok(true) => {}
                Ok(false) => {
                    let start = pulls.can_start(&candidate.image);
                    let delay = if start { PULL_RETRY_SECONDS } else { 1.0 };
                    if self.defer(&candidate, delay).await? && start {
                        pulls.start(self.engine.clone(), candidate.image);
                    }
                    return Ok(true);
                }
                Err(_) => {
                    self.defer(&candidate, PULL_RETRY_SECONDS).await?;
                    return Ok(true);
                }
            }
        }

        let mut db = self.pool.get().await.map_err(|_| Error::Unavailable)?;
        let tx = db.transaction().await.map_err(|_| Error::Unavailable)?;
        let Some(row) = tx
            .query_opt(
                "SELECT * FROM docker_allocations
             WHERE resource=$1 AND operation=$2 AND generation=$3 AND state=5 AND due<=now()
             FOR UPDATE SKIP LOCKED",
                &[
                    &candidate.resource,
                    &candidate.operation,
                    &i64::from(candidate.generation),
                ],
            )
            .await
            .map_err(|_| Error::Unavailable)?
        else {
            return Ok(true);
        };
        let job = Job::from_row(row)?;
        // The per-app row lock fences concurrent generations, including across provider replicas.
        let (state, delay) = match self.apply(&job).await {
            Ok(state) => (state, 1_i32),
            Err(Error::Invalid) => (AllocationState::Rejected, 1),
            Err(_) => (AllocationState::Progressing, 5),
        };
        tx.execute(
            "UPDATE docker_allocations SET state=$2,due=clock_timestamp()+make_interval(secs=>$3)
             WHERE resource=$1",
            &[&job.resource, &i32::from(state), &f64::from(delay)],
        )
        .await
        .map_err(|_| Error::Unavailable)?;
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(true)
    }

    pub async fn run(&self) {
        let mut pulls = Pulls::default();
        loop {
            pulls.reap();
            match self.step(&mut pulls).await {
                Ok(true) => continue,
                Ok(false) => {}
                Err(error) => tracing::warn!(%error, "Docker provider worker could not reconcile"),
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
}

impl Provider for Docker {
    fn inspect(&self) -> Call<'_, Capabilities> {
        Box::pin(async move {
            self.engine.ping().await?;
            Ok(Capabilities {
                contract: provider::CONTRACT.into(),
                private_http: false,
                domain_routes: false,
                max_replicas: MAX_REPLICAS,
            })
        })
    }

    fn validate(&self, config: HostingConfig) -> Call<'_, ConfigStatus> {
        Box::pin(async move {
            Ok(ConfigStatus {
                valid: config.instance == self.instance
                    && config.database_secret_ref == "env:DOCKER_PROVIDER_DSN",
            })
        })
    }

    fn ensure(&self, input: Allocation) -> Call<'_, Observation> {
        Box::pin(self.submit(input, false))
    }

    fn observe(&self, input: ResourceRef) -> Call<'_, Observation> {
        Box::pin(async move {
            let resource = wire::id::parse(&input.resource).ok_or(Error::Invalid)?;
            match self.job(resource).await? {
                Some(job) => self.observe_job(job).await,
                None => Ok(Observation {
                    state: AllocationState::Absent.into(),
                    generation: 0,
                    external_ref: None,
                    operation: None,
                }),
            }
        })
    }

    fn logs(&self, input: wire::hosting::RuntimeLogRequest) -> Call<'_, provider::LogStream> {
        Box::pin(async move {
            let resource = wire::id::parse(&input.resource).ok_or(Error::Invalid)?;
            if input.generation == 0
                || input.tail_lines > provider::LOG_TAIL_LIMIT
                || input.request_id.len() != 32
                || !input
                    .request_id
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit())
            {
                return Err(Error::Invalid);
            }
            let job = self
                .job(resource)
                .await?
                .filter(|job| !job.delete && job.generation == input.generation)
                .ok_or(Error::Unavailable)?;
            let container = self
                .engine
                .inspect(resource)
                .await?
                .filter(|container| job.owns(container))
                .ok_or(Error::Unavailable)?;
            tracing::debug!(
                request_id = input.request_id,
                resource,
                generation = input.generation,
                follow = input.follow,
                "Docker workload log read"
            );
            self.engine.logs(&container, input.tail_lines, input.follow)
        })
    }

    fn delete(&self, input: Allocation) -> Call<'_, Observation> {
        Box::pin(self.submit(input, true))
    }
}
