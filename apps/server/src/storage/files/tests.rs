use std::{
    env,
    fs::OpenOptions,
    io::Write as _,
    os::unix::fs::OpenOptionsExt as _,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

use futures_util::{TryStreamExt, stream};

use super::*;
use async_trait::async_trait;
use axum::{body::Bytes, http::Method};
use opendal_file_provider::{BackendConfig, DirectTransferConfig, OpenDalBackend};
use spitzli_file_storage::config::FileStorageConfig;
use url::Url;

const AREA: FileScope = FileScope {
    workspace: 7,
    area: 11,
};
const OTHER: FileScope = FileScope {
    workspace: 8,
    area: 11,
};
const CONSOLE: &str = "https://console.fixture.example";

struct Grants(Arc<AtomicBool>);

// A provider-independent implementation exercises the file service through its port.
struct CleanupBackend(Arc<AtomicBool>);

#[async_trait]
impl FileBackend for CleanupBackend {
    type WritePermit = ();

    fn proxy_drain(&self) -> Duration {
        Duration::from_secs(120)
    }
    fn ingress_drain(&self) -> Option<Duration> {
        None
    }
    fn write_permit(&self) -> Result<()> {
        Ok(())
    }
    async fn sign_put(&self, _: FileId, _: u64) -> Result<SignedTransfer> {
        Err(FailureCode::OfferingUnavailable.into())
    }
    async fn sign_get(&self, _: FileId) -> Result<SignedTransfer> {
        Err(FailureCode::OfferingUnavailable.into())
    }
    async fn size(&self, _: FileId) -> Result<u64> {
        Err(FailureCode::NotFound.into())
    }
    async fn delete(&self, _: FileId) -> Result<()> {
        if self.0.load(Ordering::Relaxed) {
            Err(FailureCode::Unavailable.into())
        } else {
            Ok(())
        }
    }
    async fn read(&self, _: FileId) -> Result<FileBody> {
        Err(FailureCode::NotFound.into())
    }
    async fn write(&self, _: (), _: FileId, _: u64, _: FileBody) -> Result<()> {
        Err(FailureCode::Unavailable.into())
    }
}

#[tokio::test]
async fn backend_failure_keeps_quota_until_cleanup_succeeds() {
    let failing = Arc::new(AtomicBool::new(true));
    let area = FileArea::new(
        AREA,
        4,
        CleanupBackend(failing.clone()),
        Box::new(Grants(Arc::new(AtomicBool::new(true)))),
    )
    .unwrap();
    let a = actor(1);
    let upload = area
        .begin(&a, request(AREA), "first", 4, UploadMode::Proxy)
        .await
        .unwrap();
    area.abort(&a, request(AREA), upload.id).await.unwrap();
    let now = Instant::now() + SIGNED_TTL + area.backend.proxy_drain();
    expect_code(
        area.reap_at(request(AREA), now).await,
        FailureCode::Unavailable,
    );
    expect_code(
        area.begin(&a, request(AREA), "second", 4, UploadMode::Proxy)
            .await,
        FailureCode::QuotaExhausted,
    );
    failing.store(false, Ordering::Relaxed);
    assert!(
        area.reap_at(request(AREA), now + CLEANUP_RETRY)
            .await
            .unwrap()
    );
    area.begin(&a, request(AREA), "second", 4, UploadMode::Proxy)
        .await
        .unwrap();
}

struct LogCapture(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for LogCapture {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[async_trait]
impl FileAuthorizer for Grants {
    async fn authorize(&self, actor: &Actor, _: FileScope, _: FileAction) -> Result<i64> {
        if actor.issuer != "https://identity.fixture.example" || !self.0.load(Ordering::Relaxed) {
            return Err(FailureCode::Forbidden.into());
        }
        actor
            .subject
            .parse()
            .map_err(|_| FailureCode::Forbidden.into())
    }
}

fn actor(principal: i64) -> Actor {
    Actor {
        issuer: "https://identity.fixture.example".into(),
        subject: principal.to_string(),
        expiry: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 300,
        scopes: None,
        mcp_token_hash: None,
    }
}

fn request(scope: FileScope) -> FileRequest {
    FileRequest::new(scope).unwrap()
}

fn body(chunks: &'static [&'static [u8]]) -> FileBody {
    Box::pin(stream::iter(
        chunks.iter().map(|chunk| Ok(Bytes::from_static(chunk))),
    ))
}

fn expect_code<T>(result: Result<T>, code: FailureCode) {
    assert_eq!(result.err().map(|failure| failure.code), Some(code));
}

fn get_env(name: &str) -> String {
    env::var(name).unwrap_or_else(|_| panic!("missing local fixture variable {name}"))
}

async fn signed(
    client: &reqwest::Client,
    transfer: &SignedTransfer,
    payload: &'static [u8],
) -> reqwest::Response {
    client
        .request(transfer.method.clone(), transfer.url.clone())
        .headers(transfer.headers.clone())
        .body(payload)
        .send()
        .await
        .map_err(reqwest::Error::without_url)
        .expect("local signed request reached fixture")
}

#[test]
fn file_ids_are_one_opaque_path_component() {
    for input in [
        "",
        "/",
        "../private",
        "//server",
        "%2e%2e",
        "00\\private",
        "0000000000000000000000000000000g",
    ] {
        expect_code(FileId::parse(input), FailureCode::InvalidInput);
    }
    assert_eq!(
        FileId::parse("0000000000000000000000000000000A")
            .unwrap()
            .to_string(),
        "0000000000000000000000000000000a"
    );
}

#[tokio::test]
async fn fixture_iam_scope_and_atomic_quota() {
    let a = actor(1);
    let allowed = Arc::new(AtomicBool::new(true));
    let area = FileArea::new(
        AREA,
        4,
        OpenDalBackend::new(BackendConfig::JailedSftp {
            endpoint: "127.0.0.1",
            user: "fixture",
            key_file: std::path::Path::new("/fixture"),
            root: "/files",
        })
        .unwrap(),
        Box::new(Grants(allowed.clone())),
    )
    .unwrap();

    expect_code(
        area.begin(&a, request(OTHER), "wrong-workspace", 4, UploadMode::Proxy)
            .await,
        FailureCode::Forbidden,
    );
    let wrong_area = FileScope {
        workspace: AREA.workspace,
        area: 50,
    };
    expect_code(
        area.begin(&a, request(wrong_area), "wrong-area", 4, UploadMode::Proxy)
            .await,
        FailureCode::Forbidden,
    );
    expect_code(
        area.begin(&a, request(AREA), "sftp-sign", 4, UploadMode::Direct)
            .await,
        FailureCode::OfferingUnavailable,
    );
    let mut scoped = a.clone();
    scoped.scopes = Some(vec!["files.read".into()]);
    expect_code(
        area.begin(&scoped, request(AREA), "wrong-scope", 4, UploadMode::Proxy)
            .await,
        FailureCode::Forbidden,
    );
    scoped.expiry = 0;
    expect_code(
        area.begin(&scoped, request(AREA), "expired", 4, UploadMode::Proxy)
            .await,
        FailureCode::Unauthenticated,
    );

    let (one, two) = tokio::join!(
        area.begin(&a, request(AREA), "one", 4, UploadMode::Proxy),
        area.begin(&a, request(AREA), "two", 4, UploadMode::Proxy),
    );
    let (upload, key) = match (one, two) {
        (Ok(upload), error) => {
            expect_code(error, FailureCode::QuotaExhausted);
            (upload, "one")
        }
        (error, Ok(upload)) => {
            expect_code(error, FailureCode::QuotaExhausted);
            (upload, "two")
        }
        _ => panic!("exactly one reservation must succeed"),
    };
    assert_eq!(
        area.begin(&a, request(AREA), key, 4, UploadMode::Proxy)
            .await
            .unwrap()
            .id,
        upload.id
    );
    expect_code(
        area.begin(&a, request(AREA), key, 3, UploadMode::Proxy)
            .await,
        FailureCode::IdempotencyConflict,
    );
    allowed.store(false, Ordering::Relaxed);
    expect_code(
        area.abort(&a, request(AREA), upload.id).await,
        FailureCode::Forbidden,
    );
}

#[tokio::test]
#[ignore = "requires the disposable MinIO fixture"]
async fn s3_direct_and_proxy() {
    let captured = Arc::new(std::sync::Mutex::new(Vec::new()));
    let audit_buffer = captured.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(move || LogCapture(audit_buffer.clone()))
        .with_ansi(false)
        .finish();
    let _subscriber = tracing::subscriber::set_default(subscriber);
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let endpoint = Url::parse(&get_env("FILE_FIXTURE_S3")).unwrap();
    assert_eq!(endpoint.host_str(), Some("127.0.0.1"));
    let access = get_env("FILE_FIXTURE_KEY");
    let secret = get_env("FILE_FIXTURE_SECRET");
    let directory = tempfile::tempdir().unwrap();
    for (name, value) in [("access", &access), ("secret", &secret)] {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(directory.path().join(name))
            .unwrap()
            .write_all(value.as_bytes())
            .unwrap();
    }
    let allowed = Arc::new(AtomicBool::new(true));
    let s3 = opendal_file_provider::S3Client::new().unwrap();
    let make_area = |scope: FileScope, direct: Option<DirectTransferConfig>| {
        let config = serde_json::json!({"backends":{"test-s3":{
            "backend":"s3", "endpoint":endpoint.as_str(), "bucket":"file-fixture",
            "region":"us-east-1",
            "credentials":{"file-key":{"access_key_file":"access","secret_key_file":"secret"}},
            "direct_transfer_ingress_drain_seconds": direct.map(|settings|settings.ingress_drain.as_secs())
        }}});
        let mut registry: FileStorageConfig = yaml_serde::from_str(&config.to_string()).unwrap();
        registry.resolve_paths(directory.path()).unwrap();
        let root = format!("/primary/{}-{}", scope.workspace, scope.area);
        FileArea::new(
            scope,
            14,
            OpenDalBackend::from_registry(&registry, "test-s3", &root, "file-key", &s3).unwrap(),
            Box::new(Grants(allowed.clone())),
        )
        .unwrap()
    };
    let area = make_area(
        AREA,
        Some(DirectTransferConfig {
            ingress_drain: Duration::from_secs(90),
        }),
    );
    let other = make_area(OTHER, None);
    let a = actor(1);
    let b = actor(2);
    let req = || request(AREA);
    let client = reqwest::Client::builder()
        // MinIO can close the connection after an intentionally rejected PUT.
        // Exercise each signed URL independently of the preceding response.
        .pool_max_idle_per_host(0)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();

    assert!(area.capabilities().direct_transfer);
    expect_code(
        other
            .begin(&a, request(OTHER), "disabled", 4, UploadMode::Direct)
            .await,
        FailureCode::OfferingUnavailable,
    );
    let correlation = req();
    let first = area
        .begin(
            &a,
            correlation,
            "private-fixture-replay-key",
            4,
            UploadMode::Direct,
        )
        .await
        .unwrap();
    let put = first.put.unwrap();
    assert!(put.url.path().starts_with("/file-fixture/primary/7-11/"));
    assert_eq!(put.method, Method::PUT);
    assert_eq!(put.content_length, Some(4));
    assert!(
        put.url
            .query_pairs()
            .any(|(key, value)| key == "X-Amz-Expires" && value == "60")
    );
    let replay = area
        .begin(
            &a,
            req(),
            "private-fixture-replay-key",
            4,
            UploadMode::Direct,
        )
        .await
        .unwrap()
        .put
        .unwrap();
    assert!(
        replay.url == put.url,
        "issuance replay must keep the original URL"
    );
    assert_eq!(replay.expires_at, put.expires_at);
    expect_code(
        area.complete(&b, req(), first.id).await,
        FailureCode::NotFound,
    );
    expect_code(
        other.complete(&a, request(OTHER), first.id).await,
        FailureCode::NotFound,
    );
    expect_code(
        area.complete(&a, req(), first.id).await,
        FailureCode::NotFound,
    );
    expect_code(
        area.download_url(&a, req(), first.id).await,
        FailureCode::NotFound,
    );

    let preflight = |origin: &'static str| {
        client
            .request(Method::OPTIONS, put.url.clone())
            .header("origin", origin)
            .header("access-control-request-method", "PUT")
            .header(
                "access-control-request-headers",
                "cache-control,content-disposition,content-type,if-none-match",
            )
    };
    let response = preflight(CONSOLE)
        .send()
        .await
        .map_err(reqwest::Error::without_url)
        .unwrap();
    assert!(response.status().is_success());
    assert_eq!(
        response
            .headers()
            .get("access-control-allow-origin")
            .unwrap(),
        CONSOLE
    );
    let denied = preflight("https://other.fixture.example")
        .send()
        .await
        .map_err(reqwest::Error::without_url)
        .unwrap();
    assert!(!denied.headers().contains_key("access-control-allow-origin"));
    let bad_length = signed(&client, &put, b"wrong").await;
    assert_eq!(bad_length.status(), 403, "changing signed length must fail");
    let mut missing_condition = put.clone();
    missing_condition.headers.remove("if-none-match");
    assert_eq!(
        signed(&client, &missing_condition, b"data").await.status(),
        400
    );
    let mut changed_type = put.clone();
    changed_type
        .headers
        .insert("content-type", "text/html".parse().unwrap());
    assert_eq!(signed(&client, &changed_type, b"data").await.status(), 403);
    let (a_put, b_put) = tokio::join!(
        signed(&client, &put, b"data"),
        signed(&client, &put, b"data"),
    );
    let mut statuses = [a_put.status().as_u16(), b_put.status().as_u16()];
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 412]);
    area.lock()
        .unwrap()
        .records
        .get_mut(&first.id)
        .unwrap()
        .expires = Instant::now();
    expect_code(
        area.begin(
            &a,
            req(),
            "private-fixture-replay-key",
            4,
            UploadMode::Direct,
        )
        .await,
        FailureCode::StaleGeneration,
    );
    area.complete(&a, req(), first.id).await.unwrap();
    area.complete(&a, req(), first.id).await.unwrap();
    assert!(
        area.begin(
            &a,
            req(),
            "private-fixture-replay-key",
            4,
            UploadMode::Direct
        )
        .await
        .unwrap()
        .put
        .is_none()
    );
    assert_eq!(signed(&client, &put, b"evil").await.status(), 412);
    let get = area.download_url(&b, req(), first.id).await.unwrap();
    let download = client
        .get(get.url)
        .headers(get.headers)
        .header("origin", CONSOLE)
        .send()
        .await
        .map_err(reqwest::Error::without_url)
        .unwrap();
    assert_eq!(
        download
            .headers()
            .get("access-control-allow-origin")
            .unwrap(),
        CONSOLE
    );
    assert_eq!(
        download.headers().get("cache-control").unwrap(),
        "private, no-store"
    );
    assert_eq!(
        download.headers().get("content-disposition").unwrap(),
        "attachment"
    );
    assert_eq!(
        download.headers().get("content-type").unwrap(),
        "application/octet-stream"
    );
    assert_eq!(download.bytes().await.unwrap().as_ref(), b"data");
    allowed.store(false, Ordering::Relaxed);
    expect_code(
        area.download_url(&b, req(), first.id).await,
        FailureCode::Forbidden,
    );
    allowed.store(true, Ordering::Relaxed);

    let cancelled = area
        .begin(&a, req(), "cancel", 5, UploadMode::Direct)
        .await
        .unwrap();
    area.abort(&a, req(), cancelled.id).await.unwrap();
    area.abort(&a, req(), cancelled.id).await.unwrap();
    assert!(
        signed(&client, &cancelled.put.unwrap(), b"still")
            .await
            .status()
            .is_success()
    );
    expect_code(
        area.complete(&a, req(), cancelled.id).await,
        FailureCode::StaleGeneration,
    );
    assert!(!area.reap_one(req()).await.unwrap());
    expect_code(
        area.begin(&a, req(), "quota", 6, UploadMode::Direct).await,
        FailureCode::QuotaExhausted,
    );
    let after_drain = Instant::now() + SIGNED_TTL + Duration::from_secs(90);
    assert!(area.reap_at(req(), after_drain).await.unwrap());
    expect_code(area.backend.size(cancelled.id).await, FailureCode::NotFound);
    assert!(!area.reap_at(req(), after_drain).await.unwrap());

    let mismatched = area
        .begin(&a, req(), "mismatch", 5, UploadMode::Direct)
        .await
        .unwrap();
    area.backend
        .write(
            area.backend.write_permit().unwrap(),
            mismatched.id,
            4,
            body(&[b"test"]),
        )
        .await
        .unwrap();
    expect_code(
        area.complete(&a, req(), mismatched.id).await,
        FailureCode::InvalidInput,
    );
    expect_code(
        area.download_url(&a, req(), mismatched.id).await,
        FailureCode::NotFound,
    );
    let expires = area
        .begin(&a, req(), "expires", 1, UploadMode::Direct)
        .await
        .unwrap();
    area.lock()
        .unwrap()
        .records
        .get_mut(&expires.id)
        .unwrap()
        .confirm_by = Instant::now();
    expect_code(
        area.complete(&a, req(), expires.id).await,
        FailureCode::StaleGeneration,
    );
    assert!(!area.reap_one(req()).await.unwrap());
    let future = Instant::now() + SIGNED_TTL + Duration::from_secs(90);
    let permits: Vec<_> = (0..4)
        .map(|_| area.backend.write_permit().unwrap())
        .collect();
    expect_code(area.reap_at(req(), future).await, FailureCode::Busy);
    drop(permits);
    assert!(area.reap_at(req(), future).await.unwrap());
    assert!(!area.reap_at(req(), future).await.unwrap());
    assert!(area.reap_at(req(), future + CLEANUP_RETRY).await.unwrap());

    let proxy = other
        .begin(&a, request(OTHER), "proxy", 5, UploadMode::Proxy)
        .await
        .unwrap();
    other
        .stream_upload(&a, request(OTHER), proxy.id, body(&[b"ab", b"cde"]))
        .await
        .unwrap();
    other
        .stream_upload(&a, request(OTHER), proxy.id, body(&[b"other"]))
        .await
        .unwrap();
    let chunks: Vec<Bytes> = other
        .stream_download(&a, request(OTHER), proxy.id)
        .await
        .unwrap()
        .try_collect()
        .await
        .unwrap();
    assert_eq!(chunks.concat(), b"abcde");
    let captured = captured.lock().unwrap();
    let audit = std::str::from_utf8(&captured).unwrap();
    assert!(
        audit.lines().any(|entry| {
            entry.contains(&correlation.request_id())
                && entry.contains("principal=1")
                && entry.contains("workspace=7")
                && entry.contains("area=11")
                && entry.contains("begin")
                && entry.contains("ok")
        }),
        "successful reservation has a correlated audit event"
    );
    for marker in [&secret, "X-Amz-Signature", "private-fixture-replay-key"] {
        assert!(
            !audit.contains(marker),
            "audit captured confidential fixture data"
        );
    }
}

#[tokio::test]
#[ignore = "requires the disposable chrooted OpenSSH fixture"]
async fn sftp_streams_and_jail() {
    let key_file = PathBuf::from(get_env("FILE_FIXTURE_SSH_KEY"));
    let other_key = PathBuf::from(get_env("FILE_FIXTURE_SSH_OTHER_KEY"));
    let allowed = Arc::new(AtomicBool::new(true));
    let s3 = opendal_file_provider::S3Client::new().unwrap();
    let make_area = |scope, endpoint: &str, user, key_file: &Path| {
        let config = serde_json::json!({"backends":{"test-sftp":{
            "backend":"sftp", "endpoint":endpoint,
            "credentials":{"file-key":{"user":user,"key_file":key_file}}
        }}});
        let mut registry: FileStorageConfig = yaml_serde::from_str(&config.to_string()).unwrap();
        registry.resolve_paths(Path::new("/")).unwrap();
        FileArea::new(
            scope,
            2 * 1024 * 1024,
            OpenDalBackend::from_registry(&registry, "test-sftp", "/files", "file-key", &s3)
                .unwrap(),
            Box::new(Grants(allowed.clone())),
        )
        .unwrap()
    };
    let a = actor(1);
    let req = || request(AREA);
    let good = get_env("FILE_FIXTURE_SSH");
    let bad = get_env("FILE_FIXTURE_SSH_WRONG_HOST_KEY");
    let area = make_area(AREA, &good, "fixturea", &key_file);
    let other = make_area(OTHER, &good, "fixtureb", &other_key);
    let wrong_host = make_area(AREA, &bad, "fixturea", &key_file);
    let wrong_account = make_area(OTHER, &good, "fixtureb", &key_file);
    assert!(!area.capabilities().direct_transfer);
    expect_code(
        wrong_host
            .backend
            .size(FileId::parse("0000000000000000000000000000000b").unwrap())
            .await,
        FailureCode::ProviderFailed,
    );
    assert_eq!(
        other
            .backend
            .size(FileId::parse("0000000000000000000000000000000a").unwrap())
            .await
            .unwrap(),
        7
    );
    expect_code(
        wrong_account
            .backend
            .size(FileId::parse("0000000000000000000000000000000a").unwrap())
            .await,
        FailureCode::ProviderFailed,
    );
    expect_code(
        area.backend
            .size(FileId::parse("0000000000000000000000000000000a").unwrap())
            .await,
        FailureCode::NotFound,
    );

    let upload = area
        .begin(&a, req(), "upload", 512 * 1024, UploadMode::Proxy)
        .await
        .unwrap();
    let large_chunk = Bytes::from(vec![b'x'; 256 * 1024]);
    let input = Box::pin(stream::iter([Ok(large_chunk.clone()), Ok(large_chunk)]));
    area.stream_upload(&a, req(), upload.id, input)
        .await
        .unwrap();
    expect_code(other.backend.size(upload.id).await, FailureCode::NotFound);
    let chunks: Vec<Bytes> = area
        .stream_download(&a, req(), upload.id)
        .await
        .unwrap()
        .try_collect()
        .await
        .unwrap();
    assert!(chunks.len() > 1);
    assert_eq!(chunks.concat(), vec![b'x'; 512 * 1024]);

    let mut unpolled = Vec::new();
    for _ in 0..4 {
        unpolled.push(
            area.backend
                .read_with_deadline(upload.id, Duration::from_millis(300))
                .await
                .unwrap(),
        );
    }
    expect_code(area.backend.size(upload.id).await, FailureCode::Busy);
    tokio::time::sleep(Duration::from_millis(350)).await;
    assert_eq!(area.backend.size(upload.id).await.unwrap(), 512 * 1024);
    for retained in &mut unpolled {
        let result: Result<Vec<Bytes>> = retained.try_collect().await;
        expect_code(result, FailureCode::Unavailable);
    }
    let permits: Vec<_> = (0..4)
        .map(|_| area.backend.write_permit().unwrap())
        .collect();
    drop(permits);

    let partial = area
        .begin(&a, req(), "partial", 6, UploadMode::Proxy)
        .await
        .unwrap();
    let (polled, waiting) = tokio::sync::oneshot::channel();
    let interrupted: FileBody = Box::pin(async_stream::try_stream! {
        yield Bytes::from_static(b"abc");
        let _ = polled.send(());
        std::future::pending::<()>().await;
    });
    let mut write = Box::pin(area.stream_upload(&a, req(), partial.id, interrupted));
    tokio::select! {
        result = &mut write => panic!("write returned before cancellation: {result:?}"),
        result = waiting => result.unwrap(),
    }
    drop(write);
    expect_code(
        area.stream_download(&a, req(), partial.id).await,
        FailureCode::NotFound,
    );
    assert!(
        area.reap_at(
            req(),
            Instant::now() + SIGNED_TTL + area.backend.proxy_drain()
        )
        .await
        .unwrap()
    );
    expect_code(area.backend.size(partial.id).await, FailureCode::NotFound);
    let busy = area
        .begin(&a, req(), "busy", 6, UploadMode::Proxy)
        .await
        .unwrap();
    let interrupted = Box::pin(stream::iter([
        Ok(Bytes::from_static(b"abc")),
        Err(FailureCode::Busy.into()),
    ]));
    expect_code(
        area.stream_upload(&a, req(), busy.id, interrupted).await,
        FailureCode::Busy,
    );
    expect_code(
        area.stream_upload(&a, req(), busy.id, body(&[b"abcdef"]))
            .await,
        FailureCode::StaleGeneration,
    );
    assert!(
        area.reap_at(
            req(),
            Instant::now() + SIGNED_TTL + area.backend.proxy_drain()
        )
        .await
        .unwrap()
    );
    expect_code(area.backend.size(busy.id).await, FailureCode::NotFound);
    expect_code(
        area.download_url(&a, req(), upload.id).await,
        FailureCode::OfferingUnavailable,
    );
}
