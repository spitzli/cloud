use super::*;
use tokio_postgres::NoTls;
use wire::plugin_events::{AppProvisioned, Event, Scope};

async fn connect(dsn: &str) -> anyhow::Result<Client> {
    let (client, connection) = tokio_postgres::connect(dsn, NoTls).await?;
    tokio::spawn(connection);
    Ok(client)
}

#[tokio::test]
#[ignore = "requires PLUGIN_JOBS_TEST_DSN pointing to an empty disposable PostgreSQL database"]
async fn durable_project_jobs_and_core_delivery() -> anyhow::Result<()> {
    let dsn = std::env::var("PLUGIN_JOBS_TEST_DSN")?;
    let mut db = connect(&dsn).await?;
    db.batch_execute(SCHEMA).await?;
    let other = connect(&dsn).await?;
    let job = |project| Job {
        project,
        id: "daily",
        kind: "report",
        request_id: "request",
        payload: b"one",
    };
    assert!(enqueue(&mut db, job(1)).await?);
    assert!(!enqueue(&mut db, job(1)).await?);
    assert!(
        enqueue(
            &mut db,
            Job {
                payload: b"two",
                ..job(1)
            }
        )
        .await
        .is_err()
    );
    assert!(enqueue(&mut db, job(2)).await?);
    let (a, b) = tokio::try_join!(claim(&db), claim(&other))?;
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_ne!(a.project(), b.project());
    assert!(claim(&other).await?.is_none());
    assert!(finish(&db, &a, Outcome::Completed).await?);
    assert!(finish(&db, &b, Outcome::Retry).await?);
    assert!(!finish(&db, &b, Outcome::Completed).await?);
    db.batch_execute("UPDATE public.spitzli_plugin_jobs SET due_at=now() WHERE state='pending'")
        .await?;
    let again = claim(&other).await?.unwrap();
    assert_eq!(again.attempt(), 2);
    assert!(!finish(&db, &b, Outcome::Failed).await?);
    assert!(finish(&db, &again, Outcome::Failed).await?);
    assert!(!enqueue(&mut db, job(a.project())).await?);

    let release = ReleaseRef {
        plugin_id: "example".into(),
        version: "1".into(),
        manifest_sha256: vec![0; 32],
    };
    let mut delivery = DeliverEventRequest {
        installation_id: "example".into(),
        release: Some(release.clone()),
        delivery_id: "12:42".into(),
        attempt: 1,
        event: Some(Event {
            event_id: "42".into(),
            scope: Some(Scope {
                target: Some(Target::ProjectId("7".into())),
            }),
            occurred_at: None,
            context: Some(wire::provider_common::RequestContext {
                request_id: "request42".into(),
            }),
            payload: Some(Default::default()),
        }),
    };
    let envelope = delivery.event.as_mut().unwrap().payload.as_mut().unwrap();
    envelope.type_url = "type.googleapis.com/spitzli.plugin.events.v1.AppProvisioned".into();
    envelope.value = AppProvisioned {
        app_id: "2".into(),
        operation_id: "42".into(),
    }
    .encode_to_vec();
    assert!(
        accept_event(&mut db, "wrong", &release, &delivery)
            .await
            .is_err()
    );
    assert!(
        accept_event(&mut db, "example", &ReleaseRef::default(), &delivery)
            .await
            .is_err()
    );
    assert!(accept_event(&mut db, "example", &release, &delivery).await?);
    delivery.attempt = 2;
    assert!(!accept_event(&mut db, "example", &release, &delivery).await?);
    let event = claim(&db).await?.unwrap();
    assert_eq!(
        (event.project(), event.id(), event.request_id.as_str()),
        (7, "event:12:42", "request42")
    );
    assert_eq!(
        Event::decode(event.payload.as_slice())?,
        delivery.event.unwrap()
    );

    db.batch_execute(
        "UPDATE public.spitzli_plugin_jobs SET attempt=7,due_at=now() WHERE state='pending'",
    )
    .await?;
    let last = claim(&db).await?.unwrap();
    assert_eq!(last.attempt(), 8);
    db.batch_execute("UPDATE public.spitzli_plugin_jobs SET due_at=now() WHERE state='pending'")
        .await?;
    assert!(!finish(&db, &last, Outcome::Completed).await?);
    assert!(claim(&db).await?.is_none());
    let row = db
        .query_one(
            "SELECT state,payload IS NULL FROM public.spitzli_plugin_jobs WHERE project=7",
            &[],
        )
        .await?;
    assert_eq!(row.get::<_, String>(0), "failed");
    assert!(row.get::<_, bool>(1));
    Ok(())
}
