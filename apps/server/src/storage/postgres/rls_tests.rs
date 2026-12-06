use super::*;
use crate::{application::worker, storage::JobStore};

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
        };
        let project = Project(admin.bootstrap_project(&actor.issuer, subject, 1).await?);
        let change = Change::create(
            subject.into(),
            format!("registry.example/app@sha256:{}", "a".repeat(64)),
            None,
        )?;
        let receipt = api
            .accept(&actor, project, Key::parse(Some("same"))?, change)
            .await?;
        created.push((actor, project, Operation::parse(receipt.operation)?));
    }

    let mut db = api.pool.get().await?;
    for index in 0..created.len() {
        let (actor, project, _) = &created[index];
        let neighbor = &created[1 - index].1;
        let tx = db.transaction().await?;
        PostgresStore::bind_actor(&tx, actor, "apps.read", Some(project))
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

    let fixture = provider::fixture::Fixture::open(&std::env::var("FIXTURE_DSN")?).await?;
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
