use std::time::Duration;

use provider::{CALL_TIMEOUT, Provider};
use wire::{
    cloud::{FailureCode, OperationState, ResourceState},
    private::{Allocation, AllocationState, Observation, ResourceRef},
};

use crate::{
    domain::Result,
    store::{Store, append_event, nonnegative},
};

const MAX_ATTEMPTS: i32 = 4;
// A retry can perform an observation and a mutation within the same lease.
const LEASE_SECONDS: i32 = 2 * CALL_TIMEOUT.as_secs() as i32 + 3;
const RECONCILE_SECONDS: i32 = 15;

struct Job {
    project: i64,
    operation: i64,
    app: i64,
    attempt: i32,
    generation: u32,
    image: String,
    replicas: u32,
    delete: bool,
    provider_started: bool,
    reconciling: bool,
}

enum Outcome {
    Observed(String),
    Progressing,
    Retry,
    Rejected,
    Unknown,
}

impl Store {
    async fn claim(&self, instance: &str) -> Result<Option<Job>> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        let row = tx.query_opt(
            "WITH next AS (
                SELECT o.project, o.id FROM operations o
                JOIN apps a ON (a.project,a.id)=(o.project,o.app)
                WHERE a.provider=$1 AND (
                    (o.state=1 AND due<=now()) OR (o.state=2 AND lease_until<=now())
                    OR (o.state=5 AND due<=now() AND (lease_until IS NULL OR lease_until<=now()))
                )
                ORDER BY o.due,o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED
             )
             UPDATE operations o SET state=CASE WHEN o.state=5 THEN 5 ELSE 2 END,
                attempts=attempts+1, lease_until=clock_timestamp()+make_interval(secs=>$2::int)
             FROM next, apps a
             WHERE (o.project,o.id)=(next.project,next.id) AND (a.project,a.id)=(o.project,o.app)
             RETURNING o.project,o.id,o.app,o.attempts,o.generation,o.action,o.state,o.provider_started,a.image,a.replicas",
            &[&instance, &LEASE_SECONDS],
        ).await?;
        let Some(row) = row else {
            return Ok(None);
        };
        let job = Job {
            project: row.try_get("project")?,
            operation: row.try_get("id")?,
            app: row.try_get("app")?,
            attempt: row.try_get("attempts")?,
            generation: nonnegative(row.try_get::<_, i64>("generation")?)?,
            image: row.try_get("image")?,
            replicas: nonnegative(row.try_get::<_, i32>("replicas")?)?,
            delete: row.try_get::<_, &str>("action")? == "apps.delete",
            provider_started: row.try_get("provider_started")?,
            reconciling: row.try_get::<_, i32>("state")?
                == i32::from(OperationState::OutcomeUnknown),
        };
        if !job.reconciling {
            append_event(&tx, job.project, job.operation).await?;
        }
        tx.commit().await?;
        Ok(Some(job))
    }

    async fn finish(&self, job: Job, outcome: Outcome) -> Result<()> {
        let mut db = self.pool.get().await?;
        let tx = db.transaction().await?;
        tx.query_one(
            "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
            &[&job.project],
        )
        .await?;
        let provider_started = job.provider_started || matches!(outcome, Outcome::Progressing);
        let (state, failure, resource, external) = match outcome {
            Outcome::Observed(reference) => (
                OperationState::Succeeded,
                None,
                Some(if job.delete {
                    ResourceState::Deleted
                } else {
                    ResourceState::Ready
                }),
                Some(reference),
            ),
            Outcome::Progressing if !job.reconciling => (OperationState::Pending, None, None, None),
            Outcome::Retry if !job.reconciling && job.attempt < MAX_ATTEMPTS => {
                (OperationState::Pending, None, None, None)
            }
            Outcome::Rejected => (
                OperationState::Failed,
                Some(FailureCode::ProviderFailed),
                Some(ResourceState::Failed),
                None,
            ),
            Outcome::Progressing | Outcome::Retry | Outcome::Unknown => (
                OperationState::OutcomeUnknown,
                Some(FailureCode::OutcomeUnknown),
                Some(ResourceState::OutcomeUnknown),
                None,
            ),
        };
        let claimed_state = if job.reconciling {
            OperationState::OutcomeUnknown
        } else {
            OperationState::Running
        };
        let delay = match state {
            OperationState::OutcomeUnknown => RECONCILE_SECONDS,
            OperationState::Pending if provider_started => 1,
            _ => job.attempt,
        };
        let changed = tx.execute(
            "UPDATE operations SET state=$4,failure=$5,lease_until=NULL,
                due=clock_timestamp()+make_interval(secs=>$6::int),provider_started=$7
             WHERE project=$1 AND id=$2 AND attempts=$3 AND state=$8 AND lease_until>clock_timestamp()",
            &[&job.project, &job.operation, &job.attempt, &i32::from(state), &failure.map(i32::from),
                &delay, &provider_started, &i32::from(claimed_state)],
        ).await?;
        if changed == 0 {
            return Ok(());
        }
        if let Some(resource) = resource {
            let observed = external.as_ref().map(|_| i64::from(job.generation));
            let changed = tx.execute(
                "UPDATE apps SET state=$4, external_ref=COALESCE($5,external_ref), observed_generation=COALESCE($6,observed_generation)
                 WHERE project=$1 AND id=$2 AND generation=$3",
                &[&job.project, &job.app, &i64::from(job.generation), &i32::from(resource), &external, &observed],
            ).await?;
            if changed == 0 {
                return Err(FailureCode::Unavailable.into());
            }
        }
        if state == OperationState::Succeeded && job.delete {
            tx.execute(
                "UPDATE projects SET reserved=reserved-1 WHERE id=$1",
                &[&job.project],
            )
            .await?;
        }
        if !job.reconciling || state != OperationState::OutcomeUnknown {
            append_event(&tx, job.project, job.operation).await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

pub async fn step(store: &Store, instance: &str, provider: &dyn Provider) -> Result<bool> {
    let Some(job) = store.claim(instance).await? else {
        return Ok(false);
    };
    let outcome = deliver(&job, provider).await;
    store.finish(job, outcome).await?;
    Ok(true)
}

async fn deliver(job: &Job, provider: &dyn Provider) -> Outcome {
    let input = Allocation {
        resource: job.app.to_string(),
        operation: job.operation.to_string(),
        generation: job.generation,
        image: job.image.clone(),
        replicas: job.replicas,
    };
    if job.attempt > 1 || job.provider_started || job.reconciling {
        let reference = ResourceRef {
            resource: input.resource.clone(),
        };
        let Ok(Ok(observation)) =
            tokio::time::timeout(CALL_TIMEOUT, provider.observe(reference)).await
        else {
            return Outcome::Retry;
        };
        if let Some(outcome) = classify(job, &observation) {
            return outcome;
        }

        let absent = observation.state == i32::from(AllocationState::Absent)
            && observation.generation == 0
            && observation.external_ref.is_none();
        let prior_generation = observation.state == i32::from(AllocationState::Ready)
            && (1..job.generation).contains(&observation.generation)
            && valid_reference(&observation).is_some();
        if !absent && !prior_generation {
            return Outcome::Unknown;
        }
        if job.provider_started || job.reconciling || job.attempt > MAX_ATTEMPTS {
            return Outcome::Retry;
        }
        // Providers fence by generation and deduplicate the same durable operation.
    }

    let invocation = if job.delete {
        provider.delete(input)
    } else {
        provider.ensure(input)
    };
    match tokio::time::timeout(CALL_TIMEOUT, invocation).await {
        Ok(Ok(observation)) => classify(job, &observation).unwrap_or(Outcome::Unknown),
        Ok(Err(provider::Error::Invalid)) if job.attempt == 1 => Outcome::Rejected,
        _ => Outcome::Retry,
    }
}

fn classify(job: &Job, observation: &Observation) -> Option<Outcome> {
    let expected = if job.delete {
        AllocationState::Deleted
    } else {
        AllocationState::Ready
    };
    if observation.generation != job.generation {
        return None;
    }
    match AllocationState::try_from(observation.state).ok()? {
        state if state == expected => {
            valid_reference(observation).map(|reference| Outcome::Observed(reference.to_owned()))
        }
        AllocationState::Progressing => Some(Outcome::Progressing),
        AllocationState::Rejected => Some(Outcome::Rejected),
        _ => None,
    }
}

fn valid_reference(observation: &Observation) -> Option<&str> {
    observation
        .external_ref
        .as_deref()
        .filter(|value| !value.is_empty() && value.len() <= 256)
}

pub async fn run(store: Store, instance: String, provider: Box<dyn Provider>) {
    let mut delay = Duration::from_millis(40);
    loop {
        match step(&store, &instance, &*provider).await {
            Ok(true) => {
                delay = Duration::from_millis(40);
                continue;
            }
            Ok(false) => {}
            Err(error) => tracing::warn!(code = %error, "worker step failed"),
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_millis(800));
    }
}

#[cfg(all(test, feature = "fixture"))]
mod tests {
    use super::*;
    use crate::{
        api::Api,
        domain::{Operation, Project},
        identity::Actor,
    };
    use wire::cloud as w;

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn durable_workflow_rollback_contention_and_lease_recovery() -> anyhow::Result<()> {
        let dsn = std::env::var("CLOUD_DSN")?;
        let fixture_dsn = std::env::var("FIXTURE_DSN")?;
        let instance = "durability-test".to_string();
        let store = Store::open(&dsn, Some(instance.clone())).await?;
        let replica = Store::open(&dsn, Some(instance.clone())).await?;
        let fixture = provider::fixture::Fixture::open(&fixture_dsn).await?;
        let actor = Actor {
            issuer: "https://issuer.example".into(),
            subject: "durability-test-actor".into(),
            expiry: u64::MAX,
            scopes: None,
        };
        let other_actor = Actor {
            subject: "durability-test-other".into(),
            ..actor.clone()
        };
        let project = Project(
            store
                .bootstrap_project(&actor.issuer, &actor.subject, 1)
                .await?,
        );
        let other = Project(
            store
                .bootstrap_project(&other_actor.issuer, &other_actor.subject, 1)
                .await?,
        );
        let api = Api(store.clone());
        let image = format!("registry.example/app@sha256:{}", "a".repeat(64));
        let input = w::CreateAppRequest {
            project: Some(project.wire()),
            name: "durable".into(),
            image,
            replicas: None,
        };
        let mut db = store.pool.get().await?;
        db.batch_execute("ALTER TABLE audit ADD CONSTRAINT reject_create CHECK (action <> 'apps.create') NOT VALID").await?;
        let failed = api.create(&actor, Some("same"), input.clone()).await;
        db.batch_execute("ALTER TABLE audit DROP CONSTRAINT reject_create")
            .await?;
        assert_eq!(failed.unwrap_err().code, FailureCode::Unavailable);
        let empty = db
            .query_one(
                "SELECT reserved, (SELECT count(*) FROM operations WHERE project=$1) AS operations,
                (SELECT count(*) FROM apps WHERE project=$1) AS apps,
                (SELECT count(*) FROM outbox WHERE project=$1) AS events FROM projects WHERE id=$1",
                &[&project.0],
            )
            .await?;
        assert_eq!(empty.get::<_, i32>("reserved"), 0);
        for field in ["operations", "apps", "events"] {
            assert_eq!(empty.get::<_, i64>(field), 0);
        }

        let create = || api.create(&actor, Some("same"), input.clone());
        let results = futures_util::future::join_all((0..12).map(|_| create())).await;
        let receipts: Vec<_> = results.into_iter().collect::<Result<_>>()?;
        assert!(receipts.windows(2).all(|pair| pair[0] == pair[1]));
        assert!(store.pool.status().size <= 8);
        assert!(replica.pool.status().size <= 8);
        let op = Operation::parse(receipts[0].operation.clone())?;
        let app = crate::domain::App::parse(receipts[0].app.clone())?;
        assert_eq!(
            api.create(&actor, Some("over-quota"), input.clone())
                .await
                .unwrap_err()
                .code,
            FailureCode::QuotaExhausted
        );
        assert_eq!(
            api.create(&other_actor, Some("same"), input.clone())
                .await
                .unwrap_err()
                .code,
            FailureCode::Forbidden
        );

        // A provider effect is committed outside of Core before the first worker disappears.
        let stale = store.claim(&instance).await?.unwrap();
        let observed = deliver(&stale, &fixture).await;
        assert!(matches!(observed, Outcome::Observed(_)));
        db.execute("UPDATE operations SET lease_until=now()-interval '1 second' WHERE project=$1 AND id=$2", &[&project.0, &op.0]).await?;
        let newer = replica.claim(&instance).await?.unwrap();
        assert_eq!(newer.attempt, 2);
        store.finish(stale, Outcome::Unknown).await?;
        assert_eq!(
            replica.operation(&actor, project, op).await?.state,
            i32::from(OperationState::Running)
        );
        let outcome = deliver(&newer, &fixture).await;
        assert!(matches!(outcome, Outcome::Observed(_)));
        replica.finish(newer, outcome).await?;
        let live = store.app(&actor, project, app).await?;
        assert_eq!(live.observed_generation, 1);
        assert_eq!(live.state, i32::from(ResourceState::Ready));
        let (fixture_conn, task) =
            tokio_postgres::connect(&fixture_dsn, tokio_postgres::NoTls).await?;
        tokio::spawn(task);
        assert_eq!(
            fixture_conn
                .query_one(
                    "SELECT count(*) FROM fixture_allocations WHERE id=$1",
                    &[&app.0]
                )
                .await?
                .get::<_, i64>(0),
            1
        );
        let events = store.events(&actor, project, op, 1).await?;
        assert!(events.terminal);
        assert_eq!(
            events
                .events
                .iter()
                .map(|event| event.cursor)
                .collect::<Vec<_>>(),
            vec![2, 3, 4]
        );
        assert_eq!(
            store
                .events(&actor, project, op, 100)
                .await
                .unwrap_err()
                .code,
            FailureCode::CursorInvalid
        );

        // Replace the direct binding with same-organization team access, then revoke it.
        let tx = db.transaction().await?;
        let team = crate::ids::next(&tx).await?;
        tx.execute("INSERT INTO teams (id, organization) SELECT $1, organization FROM projects WHERE id=$2",
            &[&team, &project.0]).await?;
        tx.commit().await?;
        db.execute("INSERT INTO members SELECT $1, principal FROM identities WHERE issuer=$2 AND subject=$3",
            &[&team, &actor.issuer, &actor.subject]).await?;
        db.execute("DELETE FROM project_roles WHERE project=$1", &[&project.0])
            .await?;
        db.execute(
            "INSERT INTO project_roles (project,team,role) VALUES ($1,$2,'deployer')",
            &[&project.0, &team],
        )
        .await?;
        assert_eq!(replica.app(&actor, project, app).await?, live);
        assert_eq!(
            replica.app(&actor, other, app).await.unwrap_err().code,
            FailureCode::Forbidden
        );
        db.execute("DELETE FROM project_roles WHERE project=$1", &[&project.0])
            .await?;
        assert_eq!(
            replica.app(&actor, project, app).await.unwrap_err().code,
            FailureCode::Forbidden
        );
        assert_eq!(
            api.create(&actor, Some("same"), input)
                .await
                .unwrap_err()
                .code,
            FailureCode::Forbidden
        );
        let counts = db
            .query_one(
                "SELECT count(*) FROM operations WHERE project=$1",
                &[&project.0],
            )
            .await?;
        assert_eq!(counts.get::<_, i64>(0), 1);
        Ok(())
    }
    #[derive(Clone, Copy)]
    enum Fault {
        Slow,
        LostReply,
    }

    #[derive(Clone)]
    struct FaultyFixture {
        fixture: std::sync::Arc<provider::fixture::Fixture>,
        fault: Fault,
        available: std::sync::Arc<std::sync::atomic::AtomicBool>,
        ensures: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    }

    impl Provider for FaultyFixture {
        fn inspect(&self) -> provider::Call<'_, wire::private::Capabilities> {
            self.fixture.inspect()
        }

        fn validate(
            &self,
            config: wire::private::FixtureConfig,
        ) -> provider::Call<'_, wire::private::ConfigStatus> {
            self.fixture.validate(config)
        }

        fn ensure(&self, input: Allocation) -> provider::Call<'_, Observation> {
            Box::pin(async move {
                use std::sync::atomic::Ordering;
                self.ensures.fetch_add(1, Ordering::Relaxed);
                let mut observation = self.fixture.ensure(input).await?;
                match self.fault {
                    Fault::Slow => {
                        tokio::time::sleep(Duration::from_secs(4)).await;
                        observation.state = AllocationState::Progressing.into();
                        Ok(observation)
                    }
                    Fault::LostReply => std::future::pending().await,
                }
            })
        }

        fn observe(&self, reference: ResourceRef) -> provider::Call<'_, Observation> {
            Box::pin(async move {
                use std::sync::atomic::Ordering;
                if self.available.load(Ordering::Relaxed) {
                    return self.fixture.observe(reference).await;
                }
                match self.fault {
                    Fault::Slow => {
                        let mut observation = self.fixture.observe(reference).await?;
                        observation.state = AllocationState::Progressing.into();
                        Ok(observation)
                    }
                    Fault::LostReply => Err(provider::Error::Unavailable),
                }
            })
        }

        fn delete(&self, input: Allocation) -> provider::Call<'_, Observation> {
            self.fixture.delete(input)
        }
    }

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn slow_and_lost_provider_replies_reconcile_and_allow_deletion() -> anyhow::Result<()> {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        };
        use tokio_stream::wrappers::TcpListenerStream;
        use wire::private::container_server::ContainerServer;

        let dsn = std::env::var("CLOUD_DSN")?;
        let fixture_dsn = std::env::var("FIXTURE_DSN")?;
        let token = std::env::var("PROVIDER_TOKEN")?;
        let (fixture_conn, driver) =
            tokio_postgres::connect(&fixture_dsn, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        for (instance, fault) in [
            ("slow-provider", Fault::Slow),
            ("lost-reply", Fault::LostReply),
        ] {
            let store = Store::open(&dsn, Some(instance.into())).await?;
            let provider = FaultyFixture {
                fixture: Arc::new(provider::fixture::Fixture::open(&fixture_dsn).await?),
                fault,
                available: Arc::new(AtomicBool::new(false)),
                ensures: Arc::new(AtomicUsize::new(0)),
            };
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let address = listener.local_addr()?;
            let service = ContainerServer::new(provider::Grpc::new(provider.clone(), &token)?);
            let server = tokio::spawn(
                tonic::transport::Server::builder()
                    .add_service(service)
                    .serve_with_incoming(TcpListenerStream::new(listener)),
            );
            let remote = provider::Remote::new(format!("http://{address}"), &token)?;
            let actor = Actor {
                issuer: "https://issuer.example".into(),
                subject: instance.into(),
                expiry: u64::MAX,
                scopes: None,
            };
            let project = Project(
                store
                    .bootstrap_project(&actor.issuer, &actor.subject, 1)
                    .await?,
            );
            let api = Api(store.clone());
            let receipt = api
                .create(
                    &actor,
                    Some("create"),
                    w::CreateAppRequest {
                        project: Some(project.wire()),
                        name: instance.into(),
                        image: format!("registry.example/app@sha256:{}", "a".repeat(64)),
                        replicas: None,
                    },
                )
                .await?;
            let app = crate::domain::App::parse(receipt.app.clone())?;
            let operation = Operation::parse(receipt.operation)?;
            assert!(step(&store, instance, &remote).await?);
            let db = store.pool.get().await?;
            let advance = || async {
                db.execute(
                    "UPDATE operations SET due=clock_timestamp() WHERE project=$1 AND id=$2",
                    &[&project.0, &operation.0],
                )
                .await
            };
            for _ in 1..MAX_ATTEMPTS {
                advance().await?;
                assert!(step(&store, instance, &remote).await?);
            }
            let state = match fault {
                Fault::Slow => OperationState::Pending,
                Fault::LostReply => OperationState::OutcomeUnknown,
            };
            let before = store.operation(&actor, project, operation).await?;
            assert_eq!(before.state, i32::from(state));
            if matches!(fault, Fault::LostReply) {
                advance().await?;
                assert!(step(&store, instance, &remote).await?);
                let after = store.operation(&actor, project, operation).await?;
                assert_eq!(after.state, i32::from(OperationState::OutcomeUnknown));
                assert_eq!(after.attempts, before.attempts + 1);
            }

            // A new Core connection reconciles the already applied operation.
            provider.available.store(true, Ordering::Relaxed);
            let restarted = Store::open(&dsn, Some(instance.into())).await?;
            advance().await?;
            assert!(step(&restarted, instance, &remote).await?);
            let final_status = restarted.operation(&actor, project, operation).await?;
            assert_eq!(final_status.state, i32::from(OperationState::Succeeded));
            assert!(final_status.failure.is_none());
            assert_eq!(provider.ensures.load(Ordering::Relaxed), 1);
            assert_eq!(
                restarted
                    .app(&actor, project, app)
                    .await?
                    .observed_generation,
                1
            );
            assert_eq!(
                fixture_conn
                    .query_one(
                        "SELECT count(*) FROM fixture_allocations WHERE id=$1 AND NOT deleted",
                        &[&app.0]
                    )
                    .await?
                    .get::<_, i64>(0),
                1
            );

            let deletion = Api(restarted.clone())
                .delete(
                    &actor,
                    Some("delete"),
                    w::DeleteAppRequest {
                        project: Some(project.wire()),
                        app: Some(app.wire()),
                        expected_generation: 1,
                    },
                )
                .await?;
            assert!(step(&restarted, instance, &remote).await?);
            let deleted = restarted
                .operation(&actor, project, Operation::parse(deletion.operation)?)
                .await?;
            assert_eq!(deleted.state, i32::from(OperationState::Succeeded));
            assert_eq!(
                db.query_one("SELECT reserved FROM projects WHERE id=$1", &[&project.0])
                    .await?
                    .get::<_, i32>(0),
                0
            );
            assert!(
                fixture_conn
                    .query_one(
                        "SELECT deleted FROM fixture_allocations WHERE id=$1",
                        &[&app.0]
                    )
                    .await?
                    .get::<_, bool>(0)
            );
            server.abort();
        }
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires native and remote fixtures in the disposable sandbox"]
    async fn private_provider_conformance() -> anyhow::Result<()> {
        use wire::private::{FixtureConfig, ResourceRef};

        let native = provider::fixture::Fixture::open(&std::env::var("FIXTURE_DSN")?).await?;
        let remote = provider::Remote::new(
            std::env::var("CLOUD_PROVIDER_ENDPOINT")?,
            &std::env::var("PROVIDER_TOKEN")?,
        )?;
        let providers: [&dyn Provider; 2] = [&native, &remote];
        for (index, provider) in providers.into_iter().enumerate() {
            let resource = ResourceRef {
                resource: (index + 1).to_string(),
            };
            let capabilities = provider.inspect().await?;
            assert_eq!(capabilities.contract, provider::CONTRACT);
            assert_eq!(capabilities.max_replicas, provider::MAX_REPLICAS);
            let config = FixtureConfig {
                instance: "test-instance".into(),
                database_secret_ref: "env:FIXTURE_DSN".into(),
            };
            assert!(provider.validate(config.clone()).await?.valid);
            assert!(
                !provider
                    .validate(FixtureConfig {
                        database_secret_ref: "missing-reference".into(),
                        ..config
                    })
                    .await?
                    .valid
            );
            assert_eq!(
                provider.observe(resource.clone()).await?.state,
                i32::from(AllocationState::Absent)
            );

            let allocation = Allocation {
                resource: resource.resource.clone(),
                operation: (index * 2 + 3).to_string(),
                generation: 1,
                image: format!("registry.example/app@sha256:{}", "a".repeat(64)),
                replicas: 1,
            };
            let first = provider.ensure(allocation.clone()).await?;
            assert_eq!(first.state, i32::from(AllocationState::Ready));
            assert_eq!(provider.ensure(allocation.clone()).await?, first);
            assert_eq!(provider.observe(resource.clone()).await?, first);
            assert!(matches!(
                provider
                    .ensure(Allocation {
                        replicas: 2,
                        ..allocation.clone()
                    })
                    .await,
                Err(provider::Error::Invalid)
            ));

            let mutation = Allocation {
                generation: 2,
                operation: (index * 2 + 4).to_string(),
                ..allocation.clone()
            };
            let removed = provider.delete(mutation.clone()).await?;
            assert_eq!(removed.generation, 2);
            assert_eq!(removed.state, i32::from(AllocationState::Deleted));
            assert_eq!(provider.delete(mutation).await?, removed);
            assert_eq!(provider.ensure(allocation).await?, removed);
            assert_eq!(provider.observe(resource).await?, removed);
        }
        Ok(())
    }
}
