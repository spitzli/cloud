use super::*;
use crate::{
    application::api::Api,
    domain::{Operation, Project},
    identity::Actor,
    storage::ControlStore,
};
use spitzli_postgres::{PostgresJobStore, PostgresStore};
use wire::cloud as w;

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL sandbox"]
async fn durable_workflow_rollback_contention_and_lease_recovery() -> anyhow::Result<()> {
    let dsn = std::env::var("CLOUD_DSN")?;
    let worker_dsn = std::env::var("CLOUD_WORKER_DSN")?;
    let admin = PostgresStore::open_admin(&std::env::var("CLOUD_ADMIN_DSN")?).await?;
    let fixture_dsn = std::env::var("FIXTURE_DSN")?;
    let instance = "durability-test".to_string();
    let store = PostgresStore::open(&dsn, Some(instance.clone())).await?;
    let replica = PostgresStore::open(&dsn, Some(instance.clone())).await?;
    let jobs = PostgresJobStore::open(&worker_dsn).await?;
    let replica_jobs = PostgresJobStore::open(&worker_dsn).await?;
    let fixture = spitzli_fixture_provider::Fixture::open(&fixture_dsn).await?;
    let actor = Actor {
        issuer: "https://issuer.example".into(),
        subject: "durability-test-actor".into(),
        expiry: u64::MAX,
        scopes: None,
        mcp_token_hash: None,
    };
    let other_actor = Actor {
        subject: "durability-test-other".into(),
        ..actor.clone()
    };
    let project = Project(
        admin
            .bootstrap_project(&actor.issuer, &actor.subject, 1)
            .await?,
    );
    let other = Project(
        admin
            .bootstrap_project(&other_actor.issuer, &other_actor.subject, 1)
            .await?,
    );
    let api = Api::new(std::sync::Arc::new(store.clone()));
    let image = format!("registry.example/app@sha256:{}", "a".repeat(64));
    let input = w::CreateAppRequest {
        project: Some(project.wire()),
        name: "durable".into(),
        image,
        replicas: None,
        http: None,
    };
    let mut db = admin.test_pool().get().await?;
    db.batch_execute(
        "ALTER TABLE audit ADD CONSTRAINT reject_create CHECK (action <> 'apps.create') NOT VALID",
    )
    .await?;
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
    assert!(store.test_pool().status().size <= 8);
    assert!(replica.test_pool().status().size <= 8);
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
    let stale = jobs.claim(&instance, LEASE).await?.unwrap();
    let observed = deliver(&stale, &fixture).await;
    assert!(matches!(observed, Outcome::Observed(_)));
    db.execute(
        "UPDATE operations SET lease_until=now()-interval '1 second' WHERE project=$1 AND id=$2",
        &[&project.0, &op.0],
    )
    .await?;
    let newer = replica_jobs.claim(&instance, LEASE).await?.unwrap();
    assert_eq!(newer.attempt, 2);
    let completion = complete(&stale, Outcome::Unknown);
    jobs.finish(stale, completion).await?;
    assert_eq!(
        replica.operation(&actor, project, op).await?.state,
        i32::from(OperationState::Running)
    );
    let outcome = deliver(&newer, &fixture).await;
    assert!(matches!(outcome, Outcome::Observed(_)));
    let completion = complete(&newer, outcome);
    replica_jobs.finish(newer, completion).await?;
    let live = store.app(&actor, project, app).await?;
    assert_eq!(live.observed_generation, 1);
    assert_eq!(live.state, i32::from(ResourceState::Ready));
    let (fixture_conn, task) = tokio_postgres::connect(&fixture_dsn, tokio_postgres::NoTls).await?;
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
    let team = PostgresStore::allocate_test_id(&tx).await?;
    tx.execute(
        "INSERT INTO teams (id, organization) SELECT $1, organization FROM projects WHERE id=$2",
        &[&team, &project.0],
    )
    .await?;
    tx.commit().await?;
    db.execute(
        "INSERT INTO members SELECT $1, principal FROM identities WHERE issuer=$2 AND subject=$3",
        &[&team, &actor.issuer, &actor.subject],
    )
    .await?;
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
    project: String,
    fixture: std::sync::Arc<spitzli_fixture_provider::Fixture>,
    fault: Fault,
    available: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ensures: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

impl Provider for FaultyFixture {
    fn inspect(&self) -> provider::Call<'_, wire::hosting::Capabilities> {
        self.fixture.inspect()
    }

    fn validate(
        &self,
        config: wire::hosting::HostingConfig,
    ) -> provider::Call<'_, wire::hosting::ConfigStatus> {
        self.fixture.validate(config)
    }

    fn ensure(&self, input: Allocation) -> provider::Call<'_, Observation> {
        Box::pin(async move {
            use std::sync::atomic::Ordering;
            if input.project != self.project {
                return Err(provider::Error::Invalid);
            }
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
            if reference.project != self.project {
                return Err(provider::Error::Invalid);
            }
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
        Box::pin(async move {
            if input.project != self.project {
                return Err(provider::Error::Invalid);
            }
            self.fixture.delete(input).await
        })
    }

    fn logs(
        &self,
        input: wire::hosting::RuntimeLogRequest,
    ) -> provider::Call<'_, provider::LogStream> {
        Box::pin(async move {
            if input.project != self.project {
                return Err(provider::Error::Invalid);
            }
            Ok(Box::pin(futures_util::stream::empty()) as provider::LogStream)
        })
    }
}

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL sandbox"]
async fn slow_and_lost_provider_replies_reconcile_and_allow_deletion() -> anyhow::Result<()> {
    use crate::{
        application::workload_logs::{LogInput, WorkloadLogs},
        identity::IdentityBinding,
    };
    use std::sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };
    use tokio_stream::wrappers::TcpListenerStream;
    use wire::hosting::{
        container_server::ContainerServer, workload_logs_server::WorkloadLogsServer,
    };

    let dsn = std::env::var("CLOUD_DSN")?;
    let worker_dsn = std::env::var("CLOUD_WORKER_DSN")?;
    let admin = PostgresStore::open_admin(&std::env::var("CLOUD_ADMIN_DSN")?).await?;
    let fixture_dsn = std::env::var("FIXTURE_DSN")?;
    let token = std::env::var("PROVIDER_TOKEN")?;
    let (fixture_conn, driver) =
        tokio_postgres::connect(&fixture_dsn, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    for (instance, fault) in [
        ("slow-provider", Fault::Slow),
        ("lost-reply", Fault::LostReply),
    ] {
        let store = PostgresStore::open(&dsn, Some(instance.into())).await?;
        let jobs = PostgresJobStore::open(&worker_dsn).await?;
        let actor = Actor {
            issuer: "https://issuer.example".into(),
            subject: instance.into(),
            expiry: u64::MAX,
            scopes: None,
            mcp_token_hash: None,
        };
        let project = Project(
            admin
                .bootstrap_project(&actor.issuer, &actor.subject, 1)
                .await?,
        );
        let provider = FaultyFixture {
            project: project.0.to_string(),
            fixture: Arc::new(spitzli_fixture_provider::Fixture::open(&fixture_dsn).await?),
            fault,
            available: Arc::new(AtomicBool::new(false)),
            ensures: Arc::new(AtomicUsize::new(0)),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let service = ContainerServer::new(provider::Grpc::new(provider.clone(), &token)?);
        let log_service = WorkloadLogsServer::new(provider::Grpc::new(provider.clone(), &token)?);
        let server = tokio::spawn(
            tonic::transport::Server::builder()
                .add_service(service)
                .add_service(log_service)
                .serve_with_incoming(TcpListenerStream::new(listener)),
        );
        let remote = provider::Remote::new(format!("http://{address}"), &token)?;
        let api = Api::new(std::sync::Arc::new(store.clone()));
        let receipt = api
            .create(
                &actor,
                Some("create"),
                w::CreateAppRequest {
                    project: Some(project.wire()),
                    name: instance.into(),
                    image: format!("registry.example/app@sha256:{}", "a".repeat(64)),
                    replicas: None,
                    http: None,
                },
            )
            .await?;
        let app = crate::domain::App::parse(receipt.app.clone())?;
        let operation = Operation::parse(receipt.operation)?;
        assert!(step(&jobs, instance, &remote).await?);
        let db = admin.test_pool().get().await?;
        let advance = || async {
            db.execute(
                "UPDATE operations SET due=clock_timestamp() WHERE project=$1 AND id=$2",
                &[&project.0, &operation.0],
            )
            .await
        };
        for _ in 1..MAX_ATTEMPTS {
            advance().await?;
            assert!(step(&jobs, instance, &remote).await?);
        }
        let state = match fault {
            Fault::Slow => OperationState::Pending,
            Fault::LostReply => OperationState::OutcomeUnknown,
        };
        let before = store.operation(&actor, project, operation).await?;
        assert_eq!(before.state, i32::from(state));
        if matches!(fault, Fault::LostReply) {
            advance().await?;
            assert!(step(&jobs, instance, &remote).await?);
            let after = store.operation(&actor, project, operation).await?;
            assert_eq!(after.state, i32::from(OperationState::OutcomeUnknown));
            assert_eq!(after.attempts, before.attempts + 1);
        }

        // A new Core connection reconciles the already applied operation.
        provider.available.store(true, Ordering::Relaxed);
        let restarted = PostgresStore::open(&dsn, Some(instance.into())).await?;
        let restarted_jobs = PostgresJobStore::open(&worker_dsn).await?;
        advance().await?;
        assert!(step(&restarted_jobs, instance, &remote).await?);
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

        admin
            .change_workload_log_grant(
                project,
                app,
                IdentityBinding::new(&actor.issuer, &actor.subject)?,
                true,
            )
            .await?;
        let logs = WorkloadLogs::new(
            Arc::new(restarted.clone()),
            instance.into(),
            Arc::new(provider::Remote::new(format!("http://{address}"), &token)?),
        );
        let history = logs
            .history(
                &actor,
                LogInput {
                    project: project.wire(),
                    app: app.wire(),
                    tail_lines: Some(1),
                },
            )
            .await?;
        assert!(!history.request_id.is_empty());

        let deletion = Api::new(std::sync::Arc::new(restarted.clone()))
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
        assert!(step(&restarted_jobs, instance, &remote).await?);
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
    use wire::hosting::{HostingConfig, ResourceRef};

    let native = spitzli_fixture_provider::Fixture::open(&std::env::var("FIXTURE_DSN")?).await?;
    let remote = provider::Remote::new(
        std::env::var("CLOUD_PROVIDER_ENDPOINT")?,
        &std::env::var("PROVIDER_TOKEN")?,
    )?;
    let providers: [&dyn Provider; 2] = [&native, &remote];
    for (index, provider) in providers.into_iter().enumerate() {
        let resource = ResourceRef {
            resource: (index + 1).to_string(),
            expected_generation: None,
            // The globally keyed fixture also accepts legacy clients without a project field.
            project: if index == 0 {
                String::new()
            } else {
                "42".into()
            },
        };
        let capabilities = provider.inspect().await?;
        assert_eq!(capabilities.contract, provider::CONTRACT);
        assert_eq!(capabilities.max_replicas, provider::MAX_REPLICAS);
        let config = HostingConfig {
            instance: "test-instance".into(),
            database_secret_ref: "env:FIXTURE_DSN".into(),
        };
        assert!(provider.validate(config.clone()).await?.valid);
        assert!(
            !provider
                .validate(HostingConfig {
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
            project: resource.project.clone(),
            resource: resource.resource.clone(),
            operation: (index * 2 + 3).to_string(),
            generation: 1,
            image: format!("registry.example/app@sha256:{}", "a".repeat(64)),
            replicas: 1,
            http: None,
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

#[test]
fn reconciliation_does_not_accept_another_operations_generation() {
    let job = Job {
        project: 1,
        app: 2,
        operation: 3,
        attempt: 2,
        generation: 1,
        image: String::new(),
        replicas: 1,
        http: None,
        delete: false,
        provider_started: true,
        reconciling: true,
        traceparent: None,
    };
    let mut observation = Observation {
        state: AllocationState::Ready.into(),
        generation: job.generation,
        external_ref: Some("deployment".into()),
        operation: Some("4".into()),
    };
    assert!(matches!(
        classify(&job, &observation),
        Some(Outcome::Unknown)
    ));
    observation.operation = Some("3".into());
    assert!(matches!(
        classify(&job, &observation),
        Some(Outcome::Observed(_))
    ));
}
