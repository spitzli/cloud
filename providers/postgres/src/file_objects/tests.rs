use super::*;
use crate::{
    identity::{AccountActor, Actor},
    open_pool,
};

const REQUEST: &str = "0123456789abcdef0123456789abcdef";
const DIGEST: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn account(subject: &str) -> AccountActor {
    AccountActor::new(
        Actor {
            issuer: "https://file-objects.example".into(),
            subject: subject.into(),
            expiry: u64::MAX,
            scopes: Some(vec!["account.workspaces".into()]),
            mcp_token_hash: None,
        },
        None,
    )
}

fn expect_code<T>(result: Result<T>, code: FailureCode) {
    assert_eq!(result.err().map(|error| error.code), Some(code));
}

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL sandbox"]
async fn durable_admission_access_and_cleanup() -> anyhow::Result<()> {
    // Managed settings are installation-wide. Give this test its own database so
    // worker polling and configuration changes do not touch any other fixture.
    let admin = std::env::var("CLOUD_ADMIN_DSN")?;
    let admin_db = open_pool(&admin)?.get().await?;
    let database = format!("files_{}", random_token()?);
    admin_db
        .batch_execute(&format!("CREATE DATABASE {database}"))
        .await?;
    let dsn = |var: &str| -> anyhow::Result<String> {
        let url = std::env::var(var)?;
        let (base, _) = url
            .rsplit_once('/')
            .ok_or_else(|| anyhow::anyhow!("expected sandbox database URL"))?;
        Ok(format!("{base}/{database}"))
    };
    let result = exercise(
        &dsn("CLOUD_ADMIN_DSN")?,
        &dsn("CLOUD_DSN")?,
        &dsn("CLOUD_WORKER_DSN")?,
    )
    .await;
    admin_db
        .batch_execute(&format!("DROP DATABASE {database} WITH (FORCE)"))
        .await?;
    result
}

async fn exercise(admin_dsn: &str, api_dsn: &str, worker_dsn: &str) -> anyhow::Result<()> {
    let admin = PostgresStore::open_admin(admin_dsn).await?;
    let db = admin.pool.get().await?;
    db.batch_execute(r#"
        SET cloud.issuer='https://file-objects.example';
        SET cloud.subject='first';
        SELECT * FROM ensure_personal_workspace(10,11,12,repeat('a',32));
        SET cloud.subject='second';
        SELECT * FROM ensure_personal_workspace(20,21,22,repeat('a',32));
        INSERT INTO file_areas(workspace,id,name,backend,backend_instance,assigned_root,credential_ref,quota_bytes)
        VALUES(11,13,'My files','s3','test-s3','/root','area-key',20);
    "#).await?;
    let api = PostgresStore::open(api_dsn, None).await?;
    let worker = PostgresFileCleanup::open(worker_dsn).await?;
    let first = account("first");
    let second = account("second");
    let access = FileAccess {
        account: &first,
        workspace: 11,
        area: 13,
        request_id: REQUEST,
    };
    let other = FileAccess {
        account: &second,
        ..access
    };
    expect_code(
        api.reserve_file(access, "key", "file", 16, DIGEST).await,
        FailureCode::OfferingUnavailable,
    );
    db.batch_execute(r#"
        INSERT INTO installation_config(revision,settings,last_import) VALUES(1,
          '{"file_storage":{"backends":{"test-s3":{"backend":"s3","bucket":"test","endpoint":"https://s3.local","region":"eu","credentials":{"area-key":{"access_key_file":"fixture-access","secret_key_file":"fixture-secret"},"other":{"access_key_file":"other-access","secret_key_file":"other-secret"}}}}}}','{}');
    "#).await?;
    let restricted = api.pool.get().await?;
    assert!(
        restricted
            .query("SELECT * FROM file_objects", &[])
            .await
            .is_err()
    );
    assert!(
        restricted
            .query("SELECT * FROM claim_file_cleanup($1)", &[&REQUEST])
            .await
            .is_err()
    );
    assert!(
        worker
            .pool
            .get()
            .await?
            .query(
                "SELECT * FROM access_file_object(11,13,'','list',NULL,NULL)",
                &[]
            )
            .await
            .is_err()
    );
    expect_code(
        api.list_files(other, PageRequest::new(None, None)?).await,
        FailureCode::NotFound,
    );
    expect_code(
        api.reserve_file(access, "bad", "file", 67_108_865, DIGEST)
            .await,
        FailureCode::InvalidInput,
    );

    // Independent database sessions contend for the last available bytes.
    let (a, b) = tokio::join!(
        api.reserve_file(access, "a", "file", 16, DIGEST),
        api.reserve_file(access, "b", "file", 16, DIGEST)
    );
    let (key, admission) = match (a, b) {
        (Ok(write), Err(err)) if err.code == FailureCode::QuotaExhausted => ("a", write),
        (Err(err), Ok(write)) if err.code == FailureCode::QuotaExhausted => ("b", write),
        _ => anyhow::bail!("expected exactly one reservation"),
    };
    let UploadAdmission::Write {
        file,
        lease,
        placement,
    } = admission
    else {
        anyhow::bail!("expected a new reservation");
    };
    let managed = serde_json::to_value(placement.managed_config.unwrap())?;
    assert_eq!(
        managed["backends"]["test-s3"]["credentials"]
            .as_object()
            .unwrap()
            .len(),
        1
    );
    expect_code(
        api.reserve_file(access, key, "file", 16, DIGEST).await,
        FailureCode::Busy,
    );
    expect_code(
        api.reserve_file(access, key, "file", 16, &"b".repeat(64))
            .await,
        FailureCode::IdempotencyConflict,
    );
    expect_code(api.read_file(access, &file.id).await, FailureCode::NotFound);
    expect_code(
        api.commit_file(access, &file.id, "invalid").await,
        FailureCode::StaleGeneration,
    );

    // A project role cannot grant access to workspace files. Revoking the owner
    // during the upload takes effect on both the streaming check and commit.
    db.batch_execute("UPDATE workspace_memberships SET role='viewer' WHERE workspace=11 AND principal=10;
        INSERT INTO project_roles(project,principal,role,customer_managed) VALUES(12,10,'project.admin',true)").await?;
    expect_code(
        api.check_file_upload(access, &file.id, &lease).await,
        FailureCode::NotFound,
    );
    expect_code(
        api.commit_file(access, &file.id, &lease).await,
        FailureCode::NotFound,
    );
    db.execute(
        "UPDATE workspace_memberships SET role='owner' WHERE workspace=11 AND principal=10",
        &[],
    )
    .await?;
    api.check_file_upload(access, &file.id, &lease).await?;
    api.commit_file(access, &file.id, &lease).await?;
    let restarted = PostgresStore::open(api_dsn, None).await?;
    assert!(
        matches!(restarted.reserve_file(access,key,"file",16,DIGEST).await?,UploadAdmission::Committed(replay) if replay.id==file.id && replay.sha256==DIGEST)
    );
    assert_eq!(
        restarted
            .list_files(access, PageRequest::new(None, None)?)
            .await?
            .items[0]
            .id,
        file.id
    );
    assert_eq!(
        restarted.read_file(access, &file.id).await?.0.size_bytes,
        "16"
    );
    expect_code(
        restarted.check_file_read(other, &file.id).await,
        FailureCode::NotFound,
    );
    // A reference carries only workspace/area/file and checksum. Capture and
    // resolution both require current account access, including on retries.
    let reference = PluginFileRef::capture(&restarted, access, &file.id).await?;
    assert_eq!(reference.resolve(&restarted, access).await?.id, file.id);
    expect_code(
        reference.resolve(&restarted, other).await,
        FailureCode::NotFound,
    );
    let mut stale = reference.clone();
    stale.sha256 = "0".repeat(64);
    expect_code(
        stale.resolve(&restarted, access).await,
        FailureCode::Forbidden,
    );
    expect_code(
        reference
            .resolve(&restarted, FileAccess { area: 14, ..access })
            .await,
        FailureCode::Forbidden,
    );
    restarted.delete_file(access, &file.id).await?;
    expect_code(
        reference.resolve(&restarted, access).await,
        FailureCode::NotFound,
    );
    expect_code(
        restarted.check_file_read(access, &file.id).await,
        FailureCode::NotFound,
    );
    expect_code(
        restarted
            .reserve_file(access, "next", "next", 16, DIGEST)
            .await,
        FailureCode::QuotaExhausted,
    );

    let claim = worker.claim_file_cleanup().await?.unwrap();
    assert!(worker.claim_file_cleanup().await?.is_none());
    worker.fail_file_cleanup(&claim).await?;
    assert!(worker.claim_file_cleanup().await?.is_none());
    db.execute("UPDATE file_objects SET due=now() WHERE id=$1", &[&file.id])
        .await?;
    let newer = worker.claim_file_cleanup().await?.unwrap();
    expect_code(
        worker.finish_file_cleanup(&claim).await,
        FailureCode::StaleGeneration,
    );
    worker.finish_file_cleanup(&newer).await?;
    expect_code(
        restarted
            .reserve_file(access, key, "file", 16, DIGEST)
            .await,
        FailureCode::StaleGeneration,
    );
    let UploadAdmission::Write {
        file: next, lease, ..
    } = restarted
        .reserve_file(access, "next", "next", 16, DIGEST)
        .await?
    else {
        anyhow::bail!("expected restored quota");
    };
    restarted.abandon_file(access, &next.id, &lease).await?;
    assert!(worker.claim_file_cleanup().await?.is_none());
    expect_code(
        restarted.commit_file(access, &next.id, &lease).await,
        FailureCode::StaleGeneration,
    );
    expect_code(
        restarted
            .reserve_file(access, "full", "next", 16, DIGEST)
            .await,
        FailureCode::QuotaExhausted,
    );
    // A disconnected client may never abandon its lease. It cannot commit after
    // expiry, and the worker cannot delete until the later provider drain deadline.
    let UploadAdmission::Write {
        file: lost,
        lease: lost_lease,
        ..
    } = restarted
        .reserve_file(access, "lost", "lost", 4, DIGEST)
        .await?
    else {
        anyhow::bail!("expected a new reservation");
    };
    db.execute(
        "UPDATE file_objects SET lease_until=now() WHERE id=$1",
        &[&lost.id],
    )
    .await?;
    expect_code(
        restarted.commit_file(access, &lost.id, &lost_lease).await,
        FailureCode::StaleGeneration,
    );
    assert!(worker.claim_file_cleanup().await?.is_none());
    db.execute("UPDATE file_objects SET due=now() WHERE id=$1", &[&lost.id])
        .await?;
    let expired = worker.claim_file_cleanup().await?.unwrap();
    assert_eq!(expired.id, lost.id);
    worker.finish_file_cleanup(&expired).await?;
    db.execute("UPDATE file_objects SET due=now() WHERE id=$1", &[&lost.id])
        .await?;
    let UploadAdmission::Write { file: again, .. } = restarted
        .reserve_file(access, "lost", "lost", 4, DIGEST)
        .await?
    else {
        anyhow::bail!("expected expired idempotency receipt");
    };
    assert_ne!(again.id, lost.id);

    let purges: i64 = db.query_one(
        "SELECT count(*) FROM file_object_audit WHERE request_id=$1 AND action='cleanup' AND outcome='purged'",
        &[&REQUEST]
    ).await?.get(0);
    assert_eq!(purges, 2);
    Ok(())
}
