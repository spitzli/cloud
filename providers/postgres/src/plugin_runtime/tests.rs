use super::*;
use crate::plugin_database::{Settings, provision};
use provider::jobs::{Outcome, claim, finish};
use std::os::unix::fs::PermissionsExt;

#[test]
fn discovery_validates_its_own_operations() {
    let catalog = schemas();
    assert_eq!(catalog.len(), 16);
    assert!(!catalog.contains_key("webhooks.accept"));
    for (name, v) in catalog {
        assert_eq!(
            is_write(&name),
            v["required"]
                .as_array()
                .unwrap()
                .iter()
                .any(|k| k == "operation_id")
        );
        assert!(!VALIDATORS[&name].is_valid(&json!({"project":99})));
    }
}

fn sign(body: &[u8], secret: &[u8], t: u64) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).unwrap();
    mac.update(format!("{t}\nexample.alpha\n7\ninvoices\n").as_bytes());
    mac.update(body);
    format!("t={t},v1={}", hex::encode(mac.finalize().into_bytes()))
}

#[tokio::test]
#[ignore = "Run via providers/postgres/test-plugin-runtime.sh in a disposable local PostgreSQL instance"]
async fn isolated_runtime() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("admin.dsn");
    let admin = std::env::var("SPITZLI_RUNTIME_DISPOSABLE")?;
    let target = admin_url(&admin)?;
    ensure!(target.path() == "/private_runtime_test" && target.host_str() == Some("127.0.0.1"));
    std::fs::write(&path, admin)?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    let settings = Settings {
        admin_dsn_file: path,
        credentials_directory: dir.path().join("data"),
        installations: BTreeMap::new(),
    };
    let a = provision(&settings, "example.alpha", true).await?;
    let b = provision(&settings, "example.beta", true).await?;
    provision(&settings, "example.alpha", true).await?;
    assert!(
        Runtime::open("example.alpha", &b.runtime_dsn_file)
            .await
            .is_err()
    );
    assert!(
        Runtime::open("example.alpha", &a.migration_dsn_file)
            .await
            .is_err()
    );
    let rt = Runtime::open("example.alpha", &a.runtime_dsn_file).await?;
    let neighbor = Runtime::open("example.beta", &b.runtime_dsn_file).await?;
    let replica = Runtime::open("example.alpha", &a.runtime_dsn_file).await?;
    let db = rt.pool.get().await?;
    assert!(
        db.batch_execute("UPDATE spitzli_runtime_identity SET installation='other'")
            .await
            .is_err()
    );
    assert!(
        db.batch_execute(&format!(
            "SELECT * FROM {}.spitzli_runtime_records",
            b.schema
        ))
        .await
        .is_err()
    );
    let call = |name: &'static str, data: Value| rt.dispatch(7, "test", name, data);
    let initial =
        json!({"key":"file","value":{"tag":"one"},"expected_revision":0,"operation_id":"op1"});
    let (left, right) = tokio::try_join!(
        call("data.put", initial.clone()),
        replica.dispatch(7, "retry", "data.put", initial.clone())
    )?;
    assert_eq!(left, right);
    assert_eq!(left["revision"], 1);
    let get = json!({"key":"file"});
    assert_eq!(call("data.get", get.clone()).await?["value"]["tag"], "one");
    assert_eq!(
        neighbor.dispatch(7, "req", "data.get", get.clone()).await,
        Err(Error::Missing)
    );
    assert_eq!(
        rt.dispatch(8, "req", "data.get", get.clone()).await,
        Err(Error::Missing)
    );
    assert_eq!(
        call("data.get", json!({"project":8,"key":"file"})).await,
        Err(Error::Invalid)
    );
    assert_eq!(
        call(
            "data.put",
            json!({"key":"file","operation_id":"op1","expected_revision":1,"value":{}})
        )
        .await,
        Err(Error::Conflict)
    );
    let competing =
        |op: &str| json!({"key":"file","operation_id":op,"expected_revision":1,"value":{"op":op}});
    let (left, right) = tokio::join!(
        call("data.put", competing("a")),
        replica.dispatch(7, "req", "data.put", competing("b"))
    );
    assert!(
        (left.is_ok() && right == Err(Error::Conflict))
            || (right.is_ok() && left == Err(Error::Conflict))
    );
    assert_eq!(
        call("data.export", json!({})).await?["items"][0]["revision"],
        2
    );
    assert!(
        call("data.list", json!({})).await?["items"][0]
            .get("value")
            .is_none()
    );
    call(
        "data.archive",
        json!({"key":"file","operation_id":"erase","expected_revision":2}),
    )
    .await?;
    assert_eq!(call("data.get", get).await?["archived"], true);
    assert_eq!(call("data.put", initial).await?["revision"], 1);
    assert_eq!(
        call(
            "jobs.enqueue",
            json!({"operation_id":"denied","id":"bad","kind":"webhook.fake","payload":{}})
        )
        .await,
        Err(Error::Invalid)
    );

    let submit = json!({"operation_id":"job","id":"a","kind":"report","payload":{"n":1}});
    call("jobs.enqueue", submit.clone()).await?;
    assert_eq!(call("jobs.enqueue", submit).await?["id"], "a");
    let job = claim(&db).await?.unwrap();
    assert_eq!(job.id(), "a");
    assert_eq!(
        call("jobs.status", json!({"id":"a"})).await?["state"],
        "leased"
    );
    assert_eq!(
        call("jobs.cancel", json!({"id":"a","operation_id":"cancel"})).await,
        Err(Error::Conflict)
    );
    assert!(finish(&db, &job, Outcome::Retry).await?);
    assert!(claim(&db).await?.is_none());
    db.batch_execute("UPDATE spitzli_plugin_jobs SET due_at=now() WHERE project=7 AND job_id='a'")
        .await?;
    let second = claim(&db).await?.unwrap();
    assert_eq!(second.attempt(), 2);
    assert!(!finish(&db, &job, Outcome::Completed).await?);
    assert!(finish(&db, &second, Outcome::Failed).await?);
    let dead = call("jobs.dead_letters", json!({})).await?;
    assert_eq!(dead["items"][0]["retryable"], true);
    assert!(dead["items"][0].get("payload").is_none());
    let retried = call("jobs.retry", json!({"id":"a","operation_id":"retry"})).await?;
    assert_eq!(retried["original_id"], "a");
    assert_eq!(
        call("jobs.retry", json!({"id":"a","operation_id":"again"})).await,
        Err(Error::Conflict)
    );
    let replay = claim(&db).await?.unwrap();
    assert_ne!(replay.id(), "a");
    assert_eq!(replay.payload, job.payload);
    assert!(finish(&db, &replay, Outcome::Completed).await?);
    assert_eq!(
        call("jobs.dead_letters", json!({})).await?["items"],
        json!([])
    );

    call("jobs.enqueue",json!({"operation_id":"delay","id":"later","kind":"report","due_at":20000000000_i64,"payload":{}})).await?;
    assert!(claim(&db).await?.is_none());
    call("jobs.cancel", json!({"id":"later","operation_id":"cancel"})).await?;
    assert_eq!(
        call("jobs.status", json!({"id":"later"})).await?["state"],
        "cancelled"
    );
    assert_eq!(
        rt.dispatch(8, "req", "jobs.status", json!({"id":"later"}))
            .await,
        Err(Error::Missing)
    );

    let schedule = json!({"operation_id":"daily","id":"report","expected_revision":0,"kind":"report","first_at":0,"interval_seconds":86400,"payload":{"day":1}});
    call("jobs.schedule", schedule).await?;
    let (tick1, tick2) = tokio::try_join!(rt.tick(7), replica.tick(7))?;
    assert_eq!(
        tick1["created"].as_array().unwrap().len() + tick2["created"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        call("jobs.schedules", json!({})).await?["items"][0]["active"],
        true
    );
    call(
        "jobs.unschedule",
        json!({"operation_id":"end","id":"report","expected_revision":1}),
    )
    .await?;
    assert_eq!(
        call("jobs.schedules", json!({})).await?["items"][0]["active"],
        false
    );
    let scheduled = claim(&db).await?.unwrap();
    assert_eq!(scheduled.kind, "report");
    assert!(finish(&db, &scheduled, Outcome::Completed).await?);
    assert!(claim(&db).await?.is_none());

    let secret = [99; 32];
    let body = br#"{"id":"evt_1","payload":{"state":"paid"}}"#;
    let t = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    let signature = sign(body, &secret, t);
    assert_eq!(
        rt.accept_webhook(8, "w", "invoices", &secret, &signature, body)
            .await,
        Err(Error::Forbidden)
    );
    assert_eq!(
        neighbor
            .accept_webhook(7, "w", "invoices", &secret, &signature, body)
            .await,
        Err(Error::Forbidden)
    );
    assert_eq!(
        rt.accept_webhook(7, "w", "other", &secret, &signature, body)
            .await,
        Err(Error::Forbidden)
    );
    assert_eq!(
        rt.accept_webhook(
            7,
            "w",
            "invoices",
            &secret,
            &sign(body, &secret, t - 301),
            body
        )
        .await,
        Err(Error::Forbidden)
    );
    let (w1, w2) = tokio::try_join!(
        rt.accept_webhook(7, "w", "invoices", &secret, &signature, body),
        replica.accept_webhook(7, "w2", "invoices", &secret, &signature, body)
    )?;
    assert_eq!(w1["id"], w2["id"]);
    assert_ne!(w1["duplicate"], w2["duplicate"]);
    let changed = br#"{"id":"evt_1","payload":{"state":"unpaid"}}"#;
    assert_eq!(
        rt.accept_webhook(
            7,
            "w3",
            "invoices",
            &secret,
            &sign(changed, &secret, t),
            changed
        )
        .await,
        Err(Error::Conflict)
    );
    assert_eq!(call("runtime.diagnostics", json!({})).await?["webhooks"], 1);
    let webhook = claim(&db).await?.unwrap();
    assert_eq!(webhook.kind, "webhook.invoices");
    assert!(finish(&db, &webhook, Outcome::Completed).await?);
    let reopened = Runtime::open("example.alpha", &a.runtime_dsn_file).await?;
    assert_eq!(
        reopened
            .accept_webhook(7, "w4", "invoices", &secret, &signature, body)
            .await?["duplicate"],
        true
    );
    assert!(claim(&db).await?.is_none());
    assert_eq!(
        neighbor
            .dispatch(7, "other", "runtime.diagnostics", json!({}))
            .await?["webhooks"],
        0
    );
    // A page is bounded by bytes as well as by row count.
    let large = "x".repeat(62_000);
    for id in ["p1", "p2", "p3"] {
        call(
            "data.put",
            json!({"key":id,"operation_id":id,"expected_revision":0,"value":{"text":large}}),
        )
        .await?;
    }
    let page = call("data.export", json!({"after":"file"})).await?;
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert_eq!(page["next"], "p1");
    assert_eq!(
        call("data.export", json!({"after":"p1"})).await?["next"],
        "p2"
    );
    assert_eq!(
        call("data.export", json!({"after":"p2"})).await?["next"],
        Value::Null
    );
    assert_eq!(call("data.put",json!({"key":"huge","operation_id":"huge","expected_revision":0,"value":{"n":"x".repeat(70000)}})).await,Err(Error::Invalid));
    // Tombstones count towards the record limit. The rejected write cannot
    // leave an orphan receipt or an over-quota record.
    db.batch_execute(
        "INSERT INTO spitzli_runtime_records(project,key,revision)
        SELECT 8, i::text, 1 FROM generate_series(1,10000) AS i",
    )
    .await?;
    let over = json!({"operation_id":"quota","key":"extra","value":{},"expected_revision":0});
    assert_eq!(
        rt.dispatch(8, "req", "data.put", over).await,
        Err(Error::Quota)
    );
    assert_eq!(
        rt.dispatch(8, "req", "data.get", json!({"key":"extra"}))
            .await,
        Err(Error::Missing)
    );
    assert_eq!(
        rt.dispatch(
            8,
            "req",
            "data.put",
            json!({"operation_id":"quota","key":"3","expected_revision":1,"value":{}})
        )
        .await?["revision"],
        2
    );

    let one = json!({"operation_id":"runonce","id":"one","kind":"work","interval_seconds":0,"first_at":0,"expected_revision":0,"payload":{}});
    call("jobs.schedule", one).await?;
    let new = call("jobs.tick", json!({"operation_id":"firsttick"})).await?;
    assert_eq!(new["created"].as_array().unwrap().len(), 1);
    assert_eq!(
        call("jobs.tick", json!({"operation_id":"firsttick"})).await?,
        new
    );
    assert_eq!(rt.tick(7).await?["created"], json!([]));
    let failed = claim(&db).await?.unwrap();
    assert!(finish(&db, &failed, Outcome::Failed).await?);
    db.batch_execute("UPDATE spitzli_plugin_jobs SET failed_at=clock_timestamp()-interval '8 days' WHERE dead_payload IS NOT NULL").await?;
    assert_eq!(
        call(
            "jobs.retry",
            json!({"operation_id":"expired","id":failed.id()})
        )
        .await,
        Err(Error::Conflict)
    );
    assert_eq!(rt.tick(7).await?["expired_payloads"], 1);
    assert_eq!(
        call("jobs.dead_letters", json!({})).await?["items"][0]["retryable"],
        false
    );
    let mut cron = json!({"id":"hourly","operation_id":"hourly","first_at":0,"kind":"report","payload":{},
                         "interval_seconds":0,"expected_revision":0,"cron":"not cron"});
    assert_eq!(
        call("jobs.schedule", cron.clone()).await,
        Err(Error::Invalid)
    );
    cron["cron"] = json!("15 * * * *");
    assert_eq!(cron_next("15 * * * *", 0, true)?, 900);
    call("jobs.schedule", cron).await?;
    assert_eq!(rt.tick(7).await?["created"].as_array().unwrap().len(), 1);
    let list = call("jobs.schedules", json!({})).await?;
    assert_eq!(list["items"][0]["id"], "hourly");
    assert_eq!(list["items"][0]["next_run"].as_i64().unwrap() % 3600, 900);
    assert_eq!(rt.tick(7).await?["created"], json!([]));
    Ok(())
}
