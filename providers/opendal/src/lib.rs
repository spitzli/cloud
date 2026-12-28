//! OpenDAL implementation of the file backend contract.
use std::{
    fs::File,
    io::Read as _,
    os::unix::fs::MetadataExt as _,
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::StreamExt;
use http::{HeaderMap, Method, Request, header};
use opendal::{HttpTransporter, OperationContext, Operator, services};
use opendal_http_transport_reqwest::ReqwestTransport;
use reqsign_aws_v4::{Credential, RequestSigner};
use reqsign_core::{Context, SignRequest};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore, mpsc},
    time,
};
use url::Url;
use wire::cloud::FailureCode;

use spitzli_domain::{Error, Result};
use spitzli_file_storage::config::{
    FileBackend as ConfiguredBackend, FileStorageConfig, canonical_root, valid_bucket,
    valid_s3_endpoint, valid_sftp_endpoint, valid_sftp_user,
};
use spitzli_file_storage::{FileBackend, FileBody, FileId, SIGNED_TTL, SignedTransfer};

const CALL: Duration = Duration::from_secs(10);
const TRANSFER: Duration = Duration::from_secs(90);
const CHUNK: usize = 256 * 1024;
const PROXY_DRAIN: Duration = TRANSFER.saturating_add(CALL.saturating_mul(3));

/// HTTP connections shared by all S3 placements. Requests are signed per backend,
/// so the client holds no credentials. Clone it instead of building one per transfer.
#[derive(Clone)]
pub struct S3Client(reqwest::Client);

impl S3Client {
    pub fn new() -> Result<Self> {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(CALL)
            // Streamed uploads cannot be replayed. Drop idle connections before servers do.
            .pool_idle_timeout(Duration::from_secs(4))
            .build()
            .map(Self)
            .map_err(|_| FailureCode::ProviderFailed.into())
    }
}

/// Operator configuration. Keep credentials and key files in the runtime secret store.
pub enum BackendConfig<'a> {
    JailedSftp {
        endpoint: &'a str,
        user: &'a str,
        key_file: &'a Path,
        root: &'a str,
    },
    S3 {
        endpoint: &'a Url,
        bucket: &'a str,
        region: &'a str,
        root: &'a str,
        access_key: &'a str,
        secret_key: &'a str,
        client: &'a S3Client,
        direct: Option<DirectTransferConfig>,
    },
}

/// Configure only for an endpoint qualified for signed length, create-only PUT,
/// and bounded ingress. The drain includes clock skew and requests admitted at expiry.
pub struct DirectTransferConfig {
    pub ingress_drain: Duration,
}

pub struct OpenDalBackend {
    operator: Operator,
    limiter: Arc<Semaphore>,
    direct: Option<DirectS3>,
}

struct DirectS3 {
    base: String,
    signer: RequestSigner,
    credentials: Credential,
    ingress_drain: Duration,
}

impl OpenDalBackend {
    pub fn from_registry(
        registry: &FileStorageConfig,
        instance: &str,
        root: &str,
        credential_ref: &str,
        client: &S3Client,
    ) -> Result<Self> {
        let backend = registry
            .placement(instance, root, credential_ref)
            .map_err(|_| FailureCode::OfferingUnavailable)?;
        match backend {
            ConfiguredBackend::Sftp {
                endpoint,
                credentials,
            } => {
                let entry = credentials
                    .get(credential_ref)
                    .ok_or(FailureCode::OfferingUnavailable)?;
                private_credential_file(&entry.key_file)?;
                Self::new(BackendConfig::JailedSftp {
                    endpoint,
                    user: &entry.user,
                    key_file: &entry.key_file,
                    root,
                })
            }
            ConfiguredBackend::S3 {
                endpoint,
                bucket,
                region,
                credentials,
                direct_transfer_ingress_drain_seconds,
            } => {
                let entry = credentials
                    .get(credential_ref)
                    .ok_or(FailureCode::OfferingUnavailable)?;
                let access_key = read_credential(&entry.access_key_file)?;
                let secret_key = read_credential(&entry.secret_key_file)?;
                let direct =
                    direct_transfer_ingress_drain_seconds.map(|seconds| DirectTransferConfig {
                        ingress_drain: Duration::from_secs(seconds),
                    });
                Self::new(BackendConfig::S3 {
                    endpoint,
                    bucket,
                    region,
                    root,
                    access_key: &access_key,
                    secret_key: &secret_key,
                    client,
                    direct,
                })
            }
        }
    }

    pub fn new(config: BackendConfig<'_>) -> Result<Self> {
        let (operator, direct) = match config {
            BackendConfig::JailedSftp {
                endpoint,
                user,
                key_file,
                root,
            } => {
                let key = key_file
                    .to_str()
                    .filter(|_| key_file.is_absolute())
                    .ok_or_else(|| Error::invalid("sftpKeyFile"))?;
                if !valid_sftp_endpoint(endpoint) || !valid_sftp_user(user) {
                    return Err(Error::invalid("sftpAccount"));
                }
                if root == "/" || !canonical_root(root) {
                    return Err(Error::invalid("sftpRoot"));
                }
                let sftp = services::Sftp::default()
                    .endpoint(endpoint)
                    .user(user)
                    .key(key)
                    .root(root)
                    .known_hosts_strategy("strict");
                (Operator::new(sftp).map_err(map)?, None)
            }
            BackendConfig::S3 {
                endpoint,
                bucket,
                region,
                root,
                access_key,
                secret_key,
                client,
                direct,
            } => {
                if !valid_s3_endpoint(endpoint)
                    || !valid_bucket(bucket)
                    || region.is_empty()
                    || access_key.is_empty()
                    || secret_key.is_empty()
                {
                    return Err(Error::invalid("s3Placement"));
                }
                if root == "/" || !canonical_root(root) {
                    return Err(Error::invalid("s3Root"));
                }
                if direct.is_some()
                    && endpoint.host_str().is_some_and(|host| {
                        host == "s3.amazonaws.com"
                            || host
                                .strip_prefix(bucket)
                                .is_some_and(|suffix| suffix.starts_with('.'))
                    })
                {
                    return Err(Error::invalid("s3Endpoint"));
                }
                let root = format!("{}/", root.trim_start_matches('/'));
                let operator =
                    Operator::new(
                        services::S3::default()
                            .endpoint(endpoint.as_str())
                            .bucket(bucket)
                            .root(&root)
                            .region(region)
                            .access_key_id(access_key)
                            .secret_access_key(secret_key)
                            .disable_config_load()
                            .disable_ec2_metadata(),
                    )
                    .map_err(map)?
                    .with_context(OperationContext::new().with_http_transport(
                        HttpTransporter::new(ReqwestTransport::from(client.0.clone())),
                    ));
                let direct = direct
                    .map(|config| {
                        if !(Duration::from_secs(1)..=Duration::from_secs(3600))
                            .contains(&config.ingress_drain)
                        {
                            return Err(Error::invalid("ingressDrain"));
                        }
                        Ok(DirectS3 {
                            base: format!(
                                "{}/{bucket}/{root}",
                                endpoint.origin().ascii_serialization()
                            ),
                            signer: RequestSigner::new("s3", region),
                            credentials: Credential {
                                access_key_id: access_key.into(),
                                secret_access_key: secret_key.into(),
                                ..Credential::default()
                            },
                            ingress_drain: config.ingress_drain,
                        })
                    })
                    .transpose()?;
                (operator, direct)
            }
        };
        Ok(Self {
            operator,
            limiter: Arc::new(Semaphore::new(4)),
            direct,
        })
    }

    pub async fn read_with_deadline(&self, id: FileId, duration: Duration) -> Result<FileBody> {
        let permit = self
            .limiter
            .clone()
            .try_acquire_owned()
            .map_err(|_| FailureCode::Busy)?;
        let deadline = time::Instant::now() + duration;
        let path = id.to_string();
        let mut bytes = time::timeout_at(deadline, async {
            let reader = bounded(self.operator.reader(&path)).await?;
            bounded(reader.into_bytes_stream(..)).await
        })
        .await
        .map_err(|_| FailureCode::Unavailable)??;
        let (tx, mut rx) = mpsc::channel(1);
        let producer = tokio::spawn(async move {
            let _permit = permit;
            time::timeout_at(deadline, async {
                loop {
                    let chunk = tokio::select! {
                        _ = tx.closed() => return Ok(()),
                        next = bytes.next() => next,
                    };
                    let Some(chunk) = chunk else {
                        return Ok(());
                    };
                    let chunk = chunk.map_err(|_| FailureCode::ProviderFailed)?;
                    if tx.send(chunk).await.is_err() {
                        return Ok(());
                    }
                }
            })
            .await
            .unwrap_or_else(|_| Err(Error::from(FailureCode::Unavailable)))
        });
        Ok(Box::pin(async_stream::try_stream! {
            while let Some(chunk) = rx.recv().await {
                yield chunk;
            }
            producer.await.map_err(|_| FailureCode::Unavailable)??;
        }))
    }
}

fn signed(
    method: Method,
    url: Url,
    mut headers: HeaderMap,
    expires_at: SystemTime,
    content_length: Option<u64>,
) -> SignedTransfer {
    // The browser supplies these transport headers itself.
    headers.remove(header::HOST);
    headers.remove(header::CONTENT_LENGTH);
    SignedTransfer {
        method,
        url,
        headers,
        expires_at,
        content_length,
    }
}

fn signed_expiry() -> Result<SystemTime> {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| FailureCode::Unavailable)?
        .as_secs();
    Ok(UNIX_EPOCH + Duration::from_secs(seconds) + SIGNED_TTL)
}

async fn bounded<T>(call: impl IntoFuture<Output = opendal::Result<T>>) -> Result<T> {
    time::timeout(CALL, call.into_future())
        .await
        .map_err(|_| FailureCode::Unavailable)?
        .map_err(map)
}

fn map(error: opendal::Error) -> Error {
    // Provider errors can contain credential-bearing URLs or internal paths.
    match error.kind() {
        opendal::ErrorKind::NotFound => FailureCode::NotFound,
        opendal::ErrorKind::ConditionNotMatch | opendal::ErrorKind::AlreadyExists => {
            FailureCode::IdempotencyConflict
        }
        _ if error.is_temporary() => FailureCode::Unavailable,
        _ => FailureCode::ProviderFailed,
    }
    .into()
}

#[async_trait]
impl FileBackend for OpenDalBackend {
    type WritePermit = OwnedSemaphorePermit;

    fn proxy_drain(&self) -> Duration {
        PROXY_DRAIN
    }
    fn ingress_drain(&self) -> Option<Duration> {
        self.direct.as_ref().map(|direct| direct.ingress_drain)
    }

    async fn sign_put(&self, id: FileId, bytes: u64) -> Result<SignedTransfer> {
        let direct = self
            .direct
            .as_ref()
            .ok_or(FailureCode::OfferingUnavailable)?;
        let expires_at = signed_expiry()?;
        // OpenDAL 0.58 does not include Content-Length in its presigned PUT.
        let req = Request::put(format!("{}{}", direct.base, id))
            .header(header::CONTENT_LENGTH, bytes.to_string())
            .header(header::IF_NONE_MATCH, "*")
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(header::CACHE_CONTROL, "private, no-store")
            .header(header::CONTENT_DISPOSITION, "attachment")
            .body(())
            .map_err(|_| FailureCode::ProviderFailed)?;
        let (mut parts, ()) = req.into_parts();
        direct
            .signer
            .sign_request(
                &Context::default(),
                &mut parts,
                Some(&direct.credentials),
                Some(SIGNED_TTL),
            )
            .await
            .map_err(|_| FailureCode::ProviderFailed)?;
        let url = Url::parse(&parts.uri.to_string()).map_err(|_| FailureCode::ProviderFailed)?;
        let required = [
            "content-length",
            "if-none-match",
            "content-type",
            "cache-control",
            "content-disposition",
        ];
        if !url.query_pairs().any(|(key, value)| {
            key == "X-Amz-SignedHeaders"
                && required
                    .iter()
                    .all(|name| value.split(';').any(|field| field == *name))
        }) {
            return Err(FailureCode::ProviderFailed.into());
        }
        Ok(signed(
            parts.method,
            url,
            parts.headers,
            expires_at,
            Some(bytes),
        ))
    }

    async fn sign_get(&self, id: FileId) -> Result<SignedTransfer> {
        self.direct
            .as_ref()
            .ok_or(FailureCode::OfferingUnavailable)?;
        let expires_at = signed_expiry()?;
        let request = bounded(
            self.operator
                .presign_read_with(&id.to_string(), SIGNED_TTL)
                .override_cache_control("private, no-store")
                .override_content_disposition("attachment")
                .override_content_type("application/octet-stream"),
        )
        .await?;
        let url =
            Url::parse(&request.uri().to_string()).map_err(|_| FailureCode::ProviderFailed)?;
        Ok(signed(
            request.method().clone(),
            url,
            request.header().clone(),
            expires_at,
            None,
        ))
    }

    async fn size(&self, id: FileId) -> Result<u64> {
        let _permit = self.limiter.try_acquire().map_err(|_| FailureCode::Busy)?;
        let metadata = bounded(self.operator.stat(&id.to_string())).await?;
        if metadata.is_file() {
            Ok(metadata.content_length())
        } else {
            Err(FailureCode::ProviderFailed.into())
        }
    }

    async fn delete(&self, id: FileId) -> Result<()> {
        let _permit = self.limiter.try_acquire().map_err(|_| FailureCode::Busy)?;
        match bounded(self.operator.delete(&id.to_string())).await {
            Err(error) if error.code == FailureCode::NotFound => Ok(()),
            result => result,
        }
    }

    async fn read(&self, id: FileId) -> Result<FileBody> {
        self.read_with_deadline(id, TRANSFER).await
    }
    fn write_permit(&self) -> Result<OwnedSemaphorePermit> {
        self.limiter
            .clone()
            .try_acquire_owned()
            .map_err(|_| FailureCode::Busy.into())
    }

    async fn write(
        &self,
        _permit: OwnedSemaphorePermit,
        id: FileId,
        expected: u64,
        mut body: FileBody,
    ) -> Result<()> {
        let deadline = time::Instant::now() + TRANSFER;
        let path = id.to_string();
        // Proxy uploads claim a fresh key in Core. Keep S3 proxy PUT compatible
        // with endpoints that lack conditional writes.
        let exclusive = self.operator.info().scheme() == "sftp";
        let mut writer = bounded(self.operator.writer_with(&path).if_not_exists(exclusive)).await?;
        let result = time::timeout_at(deadline, async {
            let mut received = 0;
            while let Some(chunk) = body.next().await {
                let chunk: Bytes = chunk?;
                received += chunk.len() as u64;
                if received > expected || chunk.len() > CHUNK {
                    return Err(Error::invalid("bodyLength"));
                }
                writer.write(chunk).await.map_err(map)?;
            }
            if received != expected {
                return Err(Error::invalid("bodyLength"));
            }
            writer.close().await.map_err(map)?;
            Ok(())
        })
        .await
        .unwrap_or_else(|_| Err(FailureCode::OutcomeUnknown.into()));
        if result.is_err() && !exclusive {
            let _ = bounded(writer.abort()).await;
        }
        result
    }
}

fn private_credential_file(path: &Path) -> Result<File> {
    let file = File::open(path).map_err(|_| FailureCode::OfferingUnavailable)?;
    let metadata = file
        .metadata()
        .map_err(|_| FailureCode::OfferingUnavailable)?;
    if !metadata.is_file()
        || metadata.uid() != rustix::process::geteuid().as_raw()
        || metadata.mode() & 0o077 != 0
    {
        return Err(FailureCode::OfferingUnavailable.into());
    }
    Ok(file)
}

fn read_credential(path: &Path) -> Result<String> {
    let mut value = String::new();
    private_credential_file(path)?
        .take(8193)
        .read_to_string(&mut value)
        .map_err(|_| FailureCode::OfferingUnavailable)?;
    if value.len() > 8192 {
        return Err(FailureCode::OfferingUnavailable.into());
    }
    let value = value.trim_end_matches(['\r', '\n']);
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(FailureCode::OfferingUnavailable.into());
    }
    Ok(value.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    #[tokio::test]
    async fn s3_placements_reuse_one_connection_with_their_own_credentials() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        // Accept once: a second connection would leave the second request unanswered.
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut requests = Vec::new();
            for _ in 0..2 {
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    head.push(stream.read_u8().await.unwrap());
                }
                requests.push(String::from_utf8(head).unwrap());
                stream
                    .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 7\r\n\r\n")
                    .await
                    .unwrap();
            }
            requests
        });
        let client = S3Client::new().unwrap();
        for (root, access_key) in [("/one", "first-key"), ("/two", "second-key")] {
            let backend = OpenDalBackend::new(BackendConfig::S3 {
                endpoint: &endpoint,
                bucket: "files",
                region: "test",
                root,
                access_key,
                secret_key: "secret",
                client: &client,
                direct: None,
            })
            .unwrap();
            let id = FileId::parse("0123456789abcdef0123456789abcdef").unwrap();
            assert_eq!(backend.size(id).await.unwrap(), 7);
        }
        let requests = server.await.unwrap();
        assert!(requests[0].contains("/one/") && requests[0].contains("first-key"));
        assert!(requests[1].contains("/two/") && requests[1].contains("second-key"));
    }
}
