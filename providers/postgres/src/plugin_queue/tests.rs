use super::*;

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL sandbox"]
async fn durable_queue_deduplicates_and_fences_consumer_leases() -> anyhow::Result<()> {
    let relay = std::env::var("CLOUD_EVENT_RELAY_DSN")?;
    let consumer = std::env::var("CLOUD_QUEUE_CONSUMER_DSN")?;
    let admin = super::super::open_pool(&std::env::var("CLOUD_ADMIN_DSN")?)?;
    crate::migrations::run(&admin).await?;
    admin
        .get()
        .await?
        .batch_execute(include_str!("../../plugin-queue-grants.sql"))
        .await?;
    let mut publisher = PostgresQueue::open(&relay).await?;
    let mut other_publisher = PostgresQueue::open(&relay).await?;
    let worker = PostgresQueueConsumer::open(&consumer).await?;
    assert!(PostgresQueueConsumer::open(&relay).await.is_err());
    assert!(PostgresQueue::open(&consumer).await.is_err());
    let roles = admin.get().await?.query_one(
        "SELECT has_column_privilege('spitzli_event_relay','plugin_queue_messages','payload','SELECT'),
                has_table_privilege('spitzli_api','plugin_queue_messages','SELECT'),
                has_column_privilege('spitzli_worker','plugin_queue_messages','payload','INSERT'),
                has_column_privilege('spitzli_queue_consumer','plugin_queue_messages','message_id','INSERT'),
                has_table_privilege('spitzli_queue_consumer','plugin_event_outbox','SELECT')", &[],
    ).await?;
    for column in 0..5 {
        assert!(!roles.get::<_, bool>(column));
    }
    let message = QueueMessage {
        message_id: "queue-test-1".into(),
        topic: "test".into(),
        payload: vec![1, 2, 3],
    };
    tokio::try_join!(
        publisher.publish(&message),
        other_publisher.publish(&message)
    )?;
    drop(publisher);
    drop(other_publisher);
    let mut publisher = PostgresQueue::open(&relay).await?;
    let conflicting = QueueMessage {
        payload: vec![4],
        ..message.clone()
    };
    assert!(publisher.publish(&conflicting).await.is_err());
    let (a, b) = tokio::try_join!(worker.claim(), worker.claim())?;
    assert_ne!(a.is_some(), b.is_some());
    let first = a.or(b).unwrap();
    assert_eq!(first.message, message);
    assert!(worker.retry(&first, Duration::ZERO).await?);
    assert!(!worker.ack(&first).await?);
    let second = worker.claim().await?.unwrap();
    assert!(!worker.retry(&first, Duration::ZERO).await?);
    // Expire the lease to simulate consumer death without sleeping.
    admin
        .get()
        .await?
        .execute(
            "UPDATE plugin_queue_messages SET available_at=clock_timestamp() WHERE message_id=$1",
            &[&message.message_id],
        )
        .await?;
    assert!(!worker.ack(&second).await?);
    let current = worker.claim().await?.unwrap();
    assert_eq!(current.message, message);
    assert!(worker.ack(&current).await?);
    assert!(!worker.ack(&current).await?);
    publisher.publish(&message).await?;
    assert!(publisher.publish(&conflicting).await.is_err());
    assert!(worker.claim().await?.is_none());
    Ok(())
}
