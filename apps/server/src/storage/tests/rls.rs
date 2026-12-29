use crate::{application::worker, storage::JobStore};
use crate::{
    domain::{App, Change, Key, Operation, Project},
    identity::Actor,
};
use spitzli_postgres::{PostgresJobStore, PostgresStore, test_support};
use spitzli_storage::ControlStore;
use std::{sync::Arc, time::Duration};
use wire::cloud as w;

type LogItem = std::result::Result<wire::hosting::RuntimeLogRecord, provider::Error>;

struct LogFixture(tokio::sync::Mutex<Option<tokio::sync::mpsc::Receiver<LogItem>>>);

impl provider::Provider for LogFixture {
    fn inspect(&self) -> provider::Call<'_, wire::hosting::Capabilities> {
        Box::pin(async { Err(provider::Error::Unavailable) })
    }

    fn validate(
        &self,
        _: wire::hosting::HostingConfig,
    ) -> provider::Call<'_, wire::hosting::ConfigStatus> {
        Box::pin(async { Err(provider::Error::Unavailable) })
    }

    fn ensure(
        &self,
        _: wire::hosting::Allocation,
    ) -> provider::Call<'_, wire::hosting::Observation> {
        Box::pin(async { Err(provider::Error::Unavailable) })
    }

    fn observe(
        &self,
        _: wire::hosting::ResourceRef,
    ) -> provider::Call<'_, wire::hosting::Observation> {
        Box::pin(async { Err(provider::Error::Unavailable) })
    }

    fn delete(
        &self,
        _: wire::hosting::Allocation,
    ) -> provider::Call<'_, wire::hosting::Observation> {
        Box::pin(async { Err(provider::Error::Unavailable) })
    }

    fn logs(&self, _: wire::hosting::RuntimeLogRequest) -> provider::Call<'_, provider::LogStream> {
        Box::pin(async {
            let records = self
                .0
                .lock()
                .await
                .take()
                .ok_or(provider::Error::Unavailable)?;
            let stream: provider::LogStream =
                Box::pin(tokio_stream::wrappers::ReceiverStream::new(records));
            Ok(stream)
        })
    }
}

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL sandbox"]
async fn workspace_revocation_stops_a_buffered_workload_log() -> anyhow::Result<()> {
    use crate::application::workload_logs::{LogInput, WorkloadLogs};
    use futures_util::StreamExt as _;
    use wire::hosting::{LogChannel, RuntimeLogRecord};
    let admin = PostgresStore::open_admin(&std::env::var("CLOUD_ADMIN_DSN")?).await?;
    let store = Arc::new(PostgresStore::open(&std::env::var("CLOUD_DSN")?, None).await?);
    let actor = Actor {
        issuer: "https://rls.example".into(),
        subject: "workspace-log-member".into(),
        expiry: u64::MAX,
        scopes: None,
        mcp_token_hash: None,
    };
    let project = Project(
        admin
            .bootstrap_project(&actor.issuer, &actor.subject, 2)
            .await?,
    );
    let mut db = admin.test_pool().get().await?;
    let tx = db.transaction().await?;
    let app = App(admin.allocate_test_ids::<1>().await?[0]);
    let principal: i64 = tx
        .query_one(
            "SELECT principal FROM identities WHERE issuer=$1 AND subject=$2",
            &[&actor.issuer, &actor.subject],
        )
        .await?
        .try_get(0)?;
    tx.execute("INSERT INTO workspace_memberships (workspace,principal,email,role,joined_at)
                SELECT workspace,$2,'log@example.invalid','viewer',clock_timestamp() FROM projects WHERE id=$1",
        &[&project.0, &principal],
    ).await?;
    tx.execute(
        "INSERT INTO apps (project,id,name,image,replicas,generation,state,provider)
                VALUES ($1,$2,'log-fixture','fixture',1,1,2,'workspace-log-fixture')",
        &[&project.0, &app.0],
    )
    .await?;
    tx.execute(
        "INSERT INTO workload_log_grants VALUES ($1,$2,$3)",
        &[&project.0, &app.0, &principal],
    )
    .await?;
    tx.commit().await?;

    use spitzli_storage::workload_logs::WorkloadLogStore as _;
    db.execute(
        "INSERT INTO iam_policies (scope,resource,effect,revision) VALUES ('projects',$1,'deny',1)",
        &[&project.0],
    )
    .await?;
    db.execute(
        "INSERT INTO iam_bindings (scope,resource,effect,ordinal,principal,permission)
          VALUES ('projects',$1,'deny',1,$2,'apps.logs.read')",
        &[&project.0, &principal],
    )
    .await?;
    let denied = store.workload_log_target(&actor, project, app, None).await;
    assert!(
        matches!(denied,Err(error) if error.code==w::FailureCode::Forbidden && error.field==Some("iamDeny"))
    );
    db.execute(
        "DELETE FROM iam_policies WHERE (scope,resource,effect)=('projects',$1,'deny')",
        &[&project.0],
    )
    .await?;

    let (sender, receiver) = tokio::sync::mpsc::channel(2);
    let logs = WorkloadLogs::new(
        store,
        "workspace-log-fixture".into(),
        Arc::new(LogFixture(tokio::sync::Mutex::new(Some(receiver)))),
    );
    let (_, _, mut stream) = logs
        .follow(
            actor,
            LogInput {
                project: project.wire(),
                app: app.wire(),
                tail_lines: None,
            },
        )
        .await?;
    let record = |message: &str| {
        Ok(RuntimeLogRecord {
            source: "fixture".into(),
            timestamp: None,
            channel: LogChannel::Stdout as i32,
            message: message.into(),
            truncated: false,
        })
    };
    sender.send(record("before revocation")).await.unwrap();
    assert_eq!(stream.next().await.unwrap()?.message, "before revocation");

    // Keep an independent log grant deliberately to test the workspace deny.
    db.execute(
        "UPDATE workspace_memberships SET revoked_at=clock_timestamp() WHERE principal=$1",
        &[&principal],
    )
    .await?;
    sender.send(record("after revocation")).await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(2), stream.next()).await?;
    assert_eq!(result.unwrap().unwrap_err().code, w::FailureCode::Forbidden);
    assert!(stream.next().await.is_none());
    Ok(())
}

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL sandbox"]
async fn app_pages_hide_deleted_apps_and_recheck_grants() -> anyhow::Result<()> {
    let admin = PostgresStore::open_admin(&std::env::var("CLOUD_ADMIN_DSN")?).await?;
    let api = PostgresStore::open(&std::env::var("CLOUD_DSN")?, None).await?;
    let actor = Actor {
        issuer: "https://rls.example".into(),
        subject: "app-list-owner".into(),
        expiry: u64::MAX,
        scopes: None,
        mcp_token_hash: None,
    };
    let project = Project(
        admin
            .bootstrap_project(&actor.issuer, &actor.subject, 2)
            .await?,
    );
    let neighbor = Project(
        admin
            .bootstrap_project(&actor.issuer, "app-list-neighbor", 1)
            .await?,
    );
    assert!(api.apps(&actor, project, 0, 1).await?.apps.is_empty());
    let mut db = admin.test_pool().get().await?;
    let tx = db.transaction().await?;
    let [first, deleted, last] = admin.allocate_test_ids().await?;
    for (id, state) in [
        (first, w::ResourceState::Ready),
        (deleted, w::ResourceState::Deleted),
        (last, w::ResourceState::Pending),
    ] {
        tx.execute(
            "INSERT INTO apps (project,id,name,image,replicas,generation,state,provider)
             VALUES ($1,$2,'test-app','fixture',1,1,$3,'list-test')",
            &[&project.0, &id, &i32::from(state)],
        )
        .await?;
    }
    tx.commit().await?;
    let first_page = api.apps(&actor, project, 0, 1).await?;
    assert_eq!(first_page.apps[0].id, Some(App(first).wire()));
    assert_eq!(first_page.next_cursor, Some(first.to_string()));
    let second_page = api.apps(&actor, project, first, 1).await?;
    assert_eq!(second_page.apps[0].id, Some(App(last).wire()));
    assert!(second_page.next_cursor.is_none());
    assert!(api.apps(&actor, project, last, 1).await?.apps.is_empty());
    assert_eq!(
        api.apps(&actor, neighbor, first, 1).await.unwrap_err().code,
        w::FailureCode::Forbidden
    );
    db.execute("DELETE FROM project_roles WHERE project=$1", &[&project.0])
        .await?;
    assert_eq!(
        api.apps(&actor, project, first, 1).await.unwrap_err().code,
        w::FailureCode::Forbidden
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL sandbox"]
async fn restricted_roles_isolate_pooled_requests_and_recover_jobs_across_projects()
-> anyhow::Result<()> {
    let api_dsn = std::env::var("CLOUD_DSN")?;
    let worker_dsn = std::env::var("CLOUD_WORKER_DSN")?;
    let admin_dsn = std::env::var("CLOUD_ADMIN_DSN")?;
    let instance = "rls-test";
    let admin = PostgresStore::open_admin(&admin_dsn).await?;
    let api = PostgresStore::open(&api_dsn, Some(instance.into())).await?;
    let jobs = PostgresJobStore::open(&worker_dsn).await?;
    assert!(PostgresStore::open(&admin_dsn, None).await.is_err());
    assert!(PostgresStore::open(&worker_dsn, None).await.is_err());
    assert!(PostgresJobStore::open(&api_dsn).await.is_err());

    let mut created = Vec::new();
    for subject in ["rls-first", "rls-second"] {
        let actor = Actor {
            issuer: "https://rls.example".into(),
            subject: subject.into(),
            expiry: u64::MAX,
            scopes: None,
            mcp_token_hash: None,
        };
        let project = Project(admin.bootstrap_project(&actor.issuer, subject, 1).await?);
        let change = Change::create(
            subject.into(),
            format!("registry.example/app@sha256:{}", "a".repeat(64)),
            None,
            None,
        )?;
        let receipt = api
            .accept(&actor, project, Key::parse(Some("same"))?, change)
            .await?;
        created.push((actor, project, Operation::parse(receipt.operation)?));
    }

    let mut db = api.test_pool().get().await?;
    for index in 0..created.len() {
        let (actor, project, _) = &created[index];
        let neighbor = &created[1 - index].1;
        let tx = db.transaction().await?;
        test_support::bind_actor(&tx, actor, "apps.read", Some(project))
            .await?
            .unwrap();
        // These SQL statements deliberately omit the repository's normal project filters.
        for table in [
            "projects",
            "apps",
            "operations",
            "idempotency",
            "outbox",
            "project_roles",
        ] {
            let column = if table == "projects" { "id" } else { "project" };
            let rows = tx
                .query(&format!("SELECT {column} FROM {table}"), &[])
                .await?;
            assert!(!rows.is_empty(), "{table}");
            assert!(
                rows.iter().all(|row| row.get::<_, i64>(0) == project.0),
                "{table}"
            );
        }
        assert_eq!(
            tx.execute("UPDATE apps SET state=2 WHERE project=$1", &[&neighbor.0])
                .await?,
            0
        );
        assert_eq!(
            tx.execute("UPDATE projects SET reserved=0 WHERE id=$1", &[&neighbor.0])
                .await?,
            0
        );
        if index == 0 {
            tx.commit().await?;
        } else {
            let rejected = tx
                .execute(
                    "INSERT INTO apps (project,id,name,image,replicas,generation,state,provider)
                 SELECT $1,id+1,name,image,replicas,generation,state,provider FROM apps",
                    &[&neighbor.0],
                )
                .await
                .unwrap_err();
            assert_eq!(
                rejected.code(),
                Some(&tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE)
            );
            tx.rollback().await?;
        }
        assert_eq!(
            db.query_one("SELECT count(*) FROM apps", &[])
                .await?
                .get::<_, i64>(0),
            0
        );
        assert_eq!(
            db.query_one("SELECT count(*) FROM identities", &[])
                .await?
                .get::<_, i64>(0),
            0
        );
    }

    let fixture = spitzli_fixture_provider::Fixture::open(&std::env::var("FIXTURE_DSN")?).await?;
    let abandoned = jobs.claim(instance, Duration::ZERO).await?.unwrap();
    assert_eq!(abandoned.attempt, 1);
    let restarted = PostgresJobStore::open(&worker_dsn).await?;
    for _ in &created {
        assert!(worker::step(&restarted, instance, &fixture).await?);
    }
    assert!(restarted.claim(instance, Duration::ZERO).await?.is_none());
    for (actor, project, operation) in created {
        let status = api.operation(&actor, project, operation).await?;
        assert_eq!(status.state, i32::from(w::OperationState::Succeeded));
        if abandoned.project == project.0 {
            assert_eq!(status.attempts, 2);
        }
    }
    Ok(())
}
