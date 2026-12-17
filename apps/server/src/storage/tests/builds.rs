use iam::APP_DEPLOY;
use std::collections::BTreeMap;
use std::sync::Arc;

use crate::{
    application::{
        builds::{BuildConfig, SourceConfig},
        worker,
    },
    domain::Change,
    storage::ControlStore,
};
use crate::{
    domain::{App, Build, Key, Operation, Project},
    identity::Actor,
};
use spitzli_postgres::{PostgresBuildQueue, PostgresJobStore, PostgresStore, test_support};
use spitzli_storage::{
    app_builds::{BuildQueue, BuildStore},
    builds::BuildAttemptLog,
};
use tokio_postgres::NoTls;
use wire::cloud::{BuildState, FailureCode};

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL sandbox"]
async fn builds_fence_leases_and_recheck_generation_and_permissions() -> anyhow::Result<()> {
    let dsn = std::env::var("CLOUD_DSN")?;
    let admin = PostgresStore::open_admin(&std::env::var("CLOUD_ADMIN_DSN")?).await?;
    let builder_dsn = std::env::var("CLOUD_BUILDER_DSN")?;
    let jobs = PostgresJobStore::open(&std::env::var("CLOUD_WORKER_DSN")?).await?;
    let builder = PostgresBuildQueue::open(&builder_dsn).await?;
    let instance = "build-queue-tests";
    let actor = Actor {
        issuer: "https://issuer.example".into(),
        subject: "build-queue-owner".into(),
        expiry: u64::MAX,
        scopes: None,
        mcp_token_hash: None,
    };
    let other = Actor {
        subject: "other-build-queue-owner".into(),
        ..actor.clone()
    };
    let project = Project(
        admin
            .bootstrap_project(&actor.issuer, &actor.subject, 2)
            .await?,
    );
    let neighbor = Project(
        admin
            .bootstrap_project(&other.issuer, &other.subject, 1)
            .await?,
    );
    let source = BuildConfig {
        builder: "/synthetic/builder".into(),
        projects: BTreeMap::from([(
            project.0.to_string(),
            SourceConfig {
                repository: Some("/synthetic/repository".into()),
                remote: None,
                allowed_ref: "refs/heads/main".into(),
                publish_repository: "localhost:7001/fixture".into(),
                deploy_repository: "localhost:5000/fixture".into(),
                provider_instance: instance.into(),
                github_webhook: None,
                gitlab_webhook: None,
                github_reporting: None,
            },
        )]),
    }
    .validate()?;
    let store = PostgresStore::open(&dsn, Some(instance.into()))
        .await?
        .with_build_sources(Some(Arc::new(source)));
    let fixture = spitzli_fixture_provider::Fixture::open(&std::env::var("FIXTURE_DSN")?).await?;
    let image = format!("localhost:5000/fixture@sha256:{}", "a".repeat(64));
    let built = format!("localhost:5000/fixture@sha256:{}", "b".repeat(64));
    let commit = "a".repeat(40);
    let original = store
        .accept(
            &actor,
            project,
            Key::parse(Some("build-test-app"))?,
            Change::create("build-test".into(), image.clone(), None, None)?,
        )
        .await?;
    let app = App::parse(original.app)?;
    assert!(worker::step(&jobs, instance, &fixture).await?);
    let build = store
        .queue_build(&actor, project, app, 1, &commit, Key::parse(Some("stale"))?)
        .await?;
    let id = Build::parse(build.id)?;
    assert_eq!(
        store
            .build(&other, project, app, id)
            .await
            .unwrap_err()
            .code,
        FailureCode::Forbidden,
    );
    assert!(builder.claim_build(&[neighbor.0]).await?.is_none());

    let configured = [project.0];
    let (a, b) = tokio::join!(
        builder.claim_build(&configured),
        builder.claim_build(&configured)
    );
    let (a, b) = (a?, b?);
    assert_ne!(a.is_some(), b.is_some());
    let first = a.or(b).unwrap();
    let mut db = admin.test_pool().get().await?;
    db.execute(
        "UPDATE app_builds SET lease_until=clock_timestamp()-interval '1 second' WHERE project=$1 AND id=$2",
        &[&project.0, &id.0],
    ).await?;
    let reclaimed = builder.claim_build(&[project.0]).await?.unwrap();
    assert_eq!(reclaimed.attempt, 2);
    store
        .finish_build(
            &first,
            Ok(built.clone()),
            Some(BuildAttemptLog {
                text: "obsolete attempt".into(),
                truncated: false,
            }),
        )
        .await?;
    let old_output = db
        .query_one(
            "SELECT count(*) FROM build_logs WHERE project=$1 AND build=$2",
            &[&project.0, &id.0],
        )
        .await?;
    assert_eq!(old_output.get::<_, i64>(0), 0);
    let running = store.build(&actor, project, app, id).await?;
    assert_eq!(running.state, i32::from(BuildState::Running));
    assert!(running.operation.is_none());
    assert_eq!(store.app(&actor, project, app).await?.generation, 1);

    store
        .accept(
            &actor,
            project,
            Key::parse(Some("intervening-update"))?,
            Change::update(app, 1, image.clone(), 1, None)?,
        )
        .await?;
    store
        .finish_build(
            &reclaimed,
            Ok(built.clone()),
            Some(BuildAttemptLog {
                text: "current attempt".into(),
                truncated: false,
            }),
        )
        .await?;
    let output = db
        .query_one(
            "SELECT text FROM build_logs WHERE project=$1 AND build=$2",
            &[&project.0, &id.0],
        )
        .await?;
    assert_eq!(output.get::<_, &str>(0), "current attempt");
    let stale = store.build(&actor, project, app, id).await?;
    assert_eq!(
        stale.failure.unwrap().code,
        i32::from(FailureCode::StaleGeneration)
    );
    assert!(stale.operation.is_none());
    assert!(worker::step(&jobs, instance, &fixture).await?);

    let abandoned = store
        .queue_build(
            &actor,
            project,
            app,
            2,
            &commit,
            Key::parse(Some("abandoned"))?,
        )
        .await?;
    let abandoned = Build::parse(abandoned.id)?;
    for attempt in 1..=4 {
        let lost = builder.claim_build(&configured).await?.unwrap();
        assert_eq!(lost.attempt, attempt);
        db.execute(
            "UPDATE app_builds SET lease_until=clock_timestamp()-interval '1 second' WHERE project=$1 AND id=$2",
            &[&project.0, &abandoned.0],
        ).await?;
    }
    let finalizer = builder.claim_build(&configured).await?.unwrap();
    assert_eq!(finalizer.attempt, 5);
    store
        .finish_build(&finalizer, Err(FailureCode::ProviderFailed), None)
        .await?;
    let exhausted = store.build(&actor, project, app, abandoned).await?;
    assert_eq!(
        exhausted.failure.unwrap().code,
        i32::from(FailureCode::ProviderFailed)
    );
    assert!(exhausted.operation.is_none());
    assert!(builder.claim_build(&configured).await?.is_none());

    let build = store
        .queue_build(
            &actor,
            project,
            app,
            2,
            &commit,
            Key::parse(Some("revoked"))?,
        )
        .await?;
    let revoked_id = Build::parse(build.id)?;
    let revoked_claim = builder.claim_build(&[project.0]).await?.unwrap();
    db.execute(
        "UPDATE project_roles SET role='viewer' WHERE project=$1",
        &[&project.0],
    )
    .await?;
    store
        .finish_build(&revoked_claim, Ok(built.clone()), None)
        .await?;
    let revoked = store.build(&actor, project, app, revoked_id).await?;
    assert_eq!(
        revoked.failure.unwrap().code,
        i32::from(FailureCode::Forbidden)
    );
    assert!(revoked.operation.is_none());
    assert_eq!(store.app(&actor, project, app).await?.image, image);
    let audit = db.query_one(
        "SELECT count(*) FROM audit WHERE project=$1 AND build IN ($2,$3) AND action='builds.fail'",
        &[&project.0, &id.0, &revoked_id.0],
    ).await?;
    assert_eq!(audit.get::<_, i64>(0), 2);

    let deployer = Actor {
        subject: "deploy-only-build-user".into(),
        ..actor.clone()
    };
    let updater = Actor {
        subject: "update-only-build-user".into(),
        ..actor.clone()
    };
    let tx = db.transaction().await?;
    let workspace: i64 = tx
        .query_one(
            "SELECT organization FROM projects WHERE id=$1",
            &[&project.0],
        )
        .await?
        .try_get(0)?;
    let [deploy_principal, deploy_role, update_principal, update_role] =
        test_support::reserve(&tx).await?;
    for (member, principal, role, permission) in [
        (&deployer, deploy_principal, deploy_role, APP_DEPLOY),
        (&updater, update_principal, update_role, "apps.update"),
    ] {
        tx.execute("INSERT INTO principals VALUES ($1,'user')", &[&principal])
            .await?;
        tx.execute(
            "INSERT INTO identities VALUES ($1,$2,$3)",
            &[&member.issuer, &member.subject, &principal],
        )
        .await?;
        tx.execute(
            "INSERT INTO workspace_roles (workspace,id,name,permissions) VALUES ($1,$2,$3,$4)",
            &[
                &workspace,
                &role,
                &member.subject,
                &&["apps.read", permission][..],
            ],
        )
        .await?;
        tx.execute(
            "INSERT INTO workspace_memberships (workspace,principal,custom_role,joined_at)
             VALUES ($1,$2,$3,clock_timestamp())",
            &[&workspace, &principal, &role],
        )
        .await?;
    }
    tx.commit().await?;

    assert_eq!(
        store
            .queue_build(
                &updater,
                project,
                app,
                2,
                &commit,
                Key::parse(Some("update-only"))?
            )
            .await
            .unwrap_err()
            .code,
        FailureCode::Forbidden,
    );
    assert_eq!(
        store
            .accept(
                &deployer,
                project,
                Key::parse(Some("deploy-only-update"))?,
                Change::update(app, 2, image.clone(), 1, None)?
            )
            .await
            .unwrap_err()
            .code,
        FailureCode::Forbidden,
    );
    let delegated = Actor {
        scopes: Some(vec![APP_DEPLOY.into()]),
        mcp_token_hash: Some([1; 32]),
        ..deployer.clone()
    };
    assert_eq!(
        store
            .queue_build(
                &delegated,
                project,
                app,
                2,
                &commit,
                Key::parse(Some("delegated-deploy"))?
            )
            .await
            .unwrap_err()
            .code,
        FailureCode::Forbidden,
    );
    let allowed = store
        .queue_build(
            &deployer,
            project,
            app,
            2,
            &commit,
            Key::parse(Some("deploy-only"))?,
        )
        .await?;
    let allowed_id = Build::parse(allowed.id)?;
    let claim = builder.claim_build(&configured).await?.unwrap();
    assert_eq!(claim.id.0, allowed_id.0);
    store.finish_build(&claim, Ok(built.clone()), None).await?;
    let allowed = store.build(&deployer, project, app, allowed_id).await?;
    assert_eq!(allowed.state, i32::from(BuildState::DeploymentQueued));
    let handoff = Operation::parse(allowed.operation)?;
    let action: String = db
        .query_one(
            "SELECT action FROM operations WHERE project=$1 AND id=$2",
            &[&project.0, &handoff.0],
        )
        .await?
        .try_get(0)?;
    assert_eq!(action, APP_DEPLOY);
    assert_eq!(store.app(&deployer, project, app).await?.image, built);
    assert!(worker::step(&jobs, instance, &fixture).await?);

    let custom_revoked = store
        .queue_build(
            &deployer,
            project,
            app,
            3,
            &commit,
            Key::parse(Some("custom-deploy-revoked"))?,
        )
        .await?;
    let custom_revoked_id = Build::parse(custom_revoked.id)?;
    let claim = builder.claim_build(&configured).await?.unwrap();
    assert_eq!(claim.id.0, custom_revoked_id.0);
    db.execute(
        "UPDATE workspace_roles SET permissions=ARRAY['apps.read','apps.update'],revision=revision+1
         WHERE workspace=$1 AND id=$2",
        &[&workspace, &deploy_role],
    ).await?;
    store.finish_build(&claim, Ok(image), None).await?;
    let custom_revoked = store
        .build(&deployer, project, app, custom_revoked_id)
        .await?;
    assert_eq!(
        custom_revoked.failure.unwrap().code,
        i32::from(FailureCode::Forbidden)
    );
    assert!(custom_revoked.operation.is_none());
    assert_eq!(store.app(&deployer, project, app).await?.image, built);

    let (raw_builder, driver) = tokio_postgres::connect(&builder_dsn, NoTls).await?;
    let driver = tokio::spawn(driver);
    let rights = raw_builder.query_one(
        "SELECT has_table_privilege('apps','SELECT'), has_column_privilege('app_builds','actor','UPDATE'), has_table_privilege('build_logs','SELECT')",
        &[],
    ).await?;
    assert!(!rights.get::<_, bool>(0));
    assert!(!rights.get::<_, bool>(1));
    assert!(!rights.get::<_, bool>(2));
    driver.abort();
    Ok(())
}
