use plugin_server::{
    PluginServer,
    auth::{self, InvocationContext, Scope, scope::Target},
};
use provider::{
    queue::{Publish, Queue},
    services::{CacheAdapter, QueueAdapter},
};
use spitzli_memory_cache::MemoryCache;
use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tonic::{Code, Request};
use wire::{
    provider_common::RequestContext,
    providers::{
        cache::v1::{Eviction, Read, Write, cache_client::CacheClient, cache_server::CacheServer},
        runtime::v1::{Call, Change},
    },
    queue::{
        PublishRequest, QueueMessage, publisher_client::PublisherClient,
        publisher_server::PublisherServer,
    },
};
const GATEWAY: &str = "provider-test-0123456789abcdef0123456789";
const INSTALLATION: &str = "9007199254740993";
const PROJECT: &str = "9007199254740997";
const OP: &str = "order-example-1";
const TOPIC: &str = "spitzli.plugin.events.v1.AppProvisioned";

fn scope(project: &str) -> Scope {
    Scope {
        target: Some(Target::ProjectId(project.into())),
    }
}
fn call(project: &str) -> Call {
    Call {
        installation_id: INSTALLATION.into(),
        scope: Some(scope(project)),
        context: Some(RequestContext {
            request_id: "b".repeat(32),
        }),
    }
}
fn change() -> Change {
    Change {
        call: Some(call(PROJECT)),
        operation_id: OP.into(),
        expected_revision: None,
    }
}
fn authorized<T>(method: &str, project: &str, operation: &str, body: T) -> Request<T> {
    let mut request = Request::new(body);
    let ctx = InvocationContext {
        issuer: "https://identity.test".into(),
        subject: "person".into(),
        installation_id: INSTALLATION.into(),
        scope: Some(scope(project)),
        action: method.into(),
        request_id: "b".repeat(32),
        expires_at_unix_seconds: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 90,
        roles: vec![],
        permissions: vec![method.into()],
        operation_id: operation.into(),
    };
    auth::attach(&mut request, &ctx).unwrap();
    request.metadata_mut().insert(
        "authorization",
        format!("Bearer {GATEWAY}").parse().unwrap(),
    );
    request
}
struct Broker(Arc<AtomicUsize>);
impl Queue for Broker {
    fn publish<'a>(&'a mut self, msg: &'a QueueMessage) -> Publish<'a> {
        Box::pin(async move {
            self.0.fetch_add(1, Ordering::SeqCst);
            if msg.payload == [0] {
                anyhow::bail!("fixture broker rejected the message")
            }
            Ok(())
        })
    }
}
#[tokio::test]
async fn gateway_drives_scoped_cache_and_confirms_durable_queue() {
    let actual = Arc::new(AtomicUsize::new(0));
    let cache = CacheAdapter::new(
        Arc::new(MemoryCache::default()),
        "fixture",
        "plugin",
        INSTALLATION,
    )
    .unwrap();
    let queue = QueueAdapter::new(
        Box::new(Broker(actual.clone())),
        INSTALLATION,
        scope(PROJECT),
        TOPIC,
    )
    .unwrap();
    let server = PluginServer::bind(
        "127.0.0.1:0".parse().unwrap(),
        "provider-secret-for-local-test-only",
    )
    .await
    .unwrap()
    .add_gateway_service(GATEWAY, CacheServer::new(cache))
    .unwrap()
    .add_gateway_service(GATEWAY, PublisherServer::new(queue))
    .unwrap();
    let url = format!("http://{}", server.local_addr().unwrap());
    let (tx, rx) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(server.serve(async {
        let _ = rx.await;
    }));
    let mut cache = CacheClient::connect(url.clone()).await.unwrap();
    let write = Write {
        change: Some(change()),
        key: "recent".into(),
        value: vec![1, 2],
        ttl_ms: 30000,
    };
    assert_eq!(
        cache.put(write.clone()).await.unwrap_err().code(),
        Code::Unauthenticated
    );
    assert_eq!(
        cache
            .put(authorized("cache.put", PROJECT, "other", write.clone()))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    let mut invalid = write.clone();
    invalid.ttl_ms = 0;
    assert_eq!(
        cache
            .put(authorized("cache.put", PROJECT, OP, invalid))
            .await
            .unwrap_err()
            .code(),
        Code::InvalidArgument
    );
    let mut invalid = write.clone();
    invalid.change.as_mut().unwrap().expected_revision = Some(12);
    assert_eq!(
        cache
            .put(authorized("cache.put", PROJECT, OP, invalid))
            .await
            .unwrap_err()
            .code(),
        Code::FailedPrecondition
    );
    cache
        .put(authorized("cache.put", PROJECT, OP, write))
        .await
        .unwrap();
    let read = |project: &str, limit| Read {
        call: Some(call(project)),
        key: "recent".into(),
        max_bytes: limit,
    };
    assert_eq!(
        cache
            .get(authorized("cache.get", PROJECT, "", read(PROJECT, 2)))
            .await
            .unwrap()
            .into_inner()
            .value,
        Some(vec![1, 2])
    );
    assert_eq!(
        cache
            .get(authorized("cache.get", PROJECT, "", read(PROJECT, 1)))
            .await
            .unwrap_err()
            .code(),
        Code::ResourceExhausted
    );
    assert_eq!(
        cache
            .get(authorized("cache.get", PROJECT, "", read("5", 2)))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    assert!(
        cache
            .get(authorized("cache.get", "5", "", read("5", 2)))
            .await
            .unwrap()
            .into_inner()
            .value
            .is_none()
    );
    let eviction = Eviction {
        change: Some(change()),
        key: "recent".into(),
    };
    cache
        .evict(authorized("cache.evict", PROJECT, OP, eviction))
        .await
        .unwrap();
    assert!(
        cache
            .get(authorized("cache.get", PROJECT, "", read(PROJECT, 2)))
            .await
            .unwrap()
            .into_inner()
            .value
            .is_none()
    );
    let mut queue = PublisherClient::connect(url).await.unwrap();
    let publish = |topic: &str, payload: u8| {
        authorized(
            "queue.publish",
            PROJECT,
            OP,
            PublishRequest {
                change: Some(change()),
                message: Some(QueueMessage {
                    message_id: OP.into(),
                    topic: topic.into(),
                    payload: vec![payload],
                }),
            },
        )
    };
    assert_eq!(
        queue.publish(publish("other", 1)).await.unwrap_err().code(),
        Code::PermissionDenied
    );
    assert_eq!(actual.load(Ordering::SeqCst), 0);
    assert_eq!(
        queue
            .publish(publish(TOPIC, 1))
            .await
            .unwrap()
            .into_inner()
            .message_id,
        OP
    );
    let mut rejected = change();
    rejected.operation_id = "order-example-2".into();
    let msg = QueueMessage {
        message_id: rejected.operation_id.clone(),
        topic: TOPIC.into(),
        payload: vec![0],
    };
    let error = queue
        .publish(authorized(
            "queue.publish",
            PROJECT,
            "order-example-2",
            PublishRequest {
                change: Some(rejected),
                message: Some(msg),
            },
        ))
        .await
        .unwrap_err();
    assert_eq!(error.code(), Code::Unavailable);
    assert!(!error.message().contains("fixture"));
    assert_eq!(actual.load(Ordering::SeqCst), 2);
    tx.send(()).unwrap();
    task.await.unwrap().unwrap();
}
