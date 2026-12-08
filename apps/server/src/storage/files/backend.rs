use std::{
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    body::Bytes,
    http::{HeaderMap, Method, Request, header},
};
use futures_util::StreamExt;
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

use super::{FileBody, FileId, FileScope, SignedTransfer};
use crate::domain::{Error, Result};

const CALL: Duration = Duration::from_secs(10);
const TRANSFER: Duration = Duration::from_secs(90);
const CHUNK: usize = 256 * 1024;
pub(super) const PROXY_DRAIN: Duration = TRANSFER.saturating_add(CALL.saturating_mul(3));
pub(super) const SIGNED_TTL: Duration = Duration::from_secs(60);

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
        access_key: &'a str,
        secret_key: &'a str,
        direct: Option<DirectTransferConfig>,
    },
}

/// Configure only for an endpoint qualified for signed length, create-only PUT,
/// and bounded ingress. The drain includes clock skew and requests admitted at expiry.
pub struct DirectTransferConfig {
    pub ingress_drain: Duration,
}

pub(super) struct Backend {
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

impl Backend {
    pub(super) fn new(scope: FileScope, config: BackendConfig<'_>) -> Result<Self> {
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
                if !valid_sftp_endpoint(endpoint)
                    || user.is_empty()
                    || !user
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                {
                    return Err(Error::invalid("sftpAccount"));
                }
                if !valid_sftp_root(root) {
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
                access_key,
                secret_key,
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
                let root = format!("w{}/a{}/", scope.workspace, scope.area);
                let client = reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .no_proxy()
                    .connect_timeout(CALL)
                    .build()
                    .map_err(|_| FailureCode::ProviderFailed)?;
                let operator = Operator::new(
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
                .with_context(
                    OperationContext::new()
                        .with_http_transport(HttpTransporter::new(ReqwestTransport::from(client))),
                );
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

    pub(super) fn ingress_drain(&self) -> Option<Duration> {
        self.direct.as_ref().map(|direct| direct.ingress_drain)
    }

    pub(super) async fn sign_put(&self, id: FileId, bytes: u64) -> Result<SignedTransfer> {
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

    pub(super) async fn sign_get(&self, id: FileId) -> Result<SignedTransfer> {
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

    pub(super) async fn size(&self, id: FileId) -> Result<u64> {
        let _permit = self.limiter.try_acquire().map_err(|_| FailureCode::Busy)?;
        let metadata = bounded(self.operator.stat(&id.to_string())).await?;
        if metadata.is_file() {
            Ok(metadata.content_length())
        } else {
            Err(FailureCode::ProviderFailed.into())
        }
    }

    pub(super) async fn delete(&self, id: FileId) -> Result<()> {
        let _permit = self.limiter.try_acquire().map_err(|_| FailureCode::Busy)?;
        match bounded(self.operator.delete(&id.to_string())).await {
            Err(error) if error.code == FailureCode::NotFound => Ok(()),
            result => result,
        }
    }

    pub(super) async fn read(&self, id: FileId) -> Result<FileBody> {
        self.read_with_deadline(id, TRANSFER).await
    }

    pub(super) async fn read_with_deadline(
        &self,
        id: FileId,
        duration: Duration,
    ) -> Result<FileBody> {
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

    pub(super) fn write_permit(&self) -> Result<OwnedSemaphorePermit> {
        self.limiter
            .clone()
            .try_acquire_owned()
            .map_err(|_| FailureCode::Busy.into())
    }

    pub(super) async fn write(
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

fn valid_s3_endpoint(endpoint: &Url) -> bool {
    let https = endpoint.scheme() == "https";
    let local_fixture =
        cfg!(test) && endpoint.scheme() == "http" && endpoint.host_str() == Some("127.0.0.1");
    (https || local_fixture)
        && endpoint.host_str().is_some()
        && endpoint.path() == "/"
        && endpoint.username().is_empty()
        && endpoint.password().is_none()
        && endpoint.query().is_none()
        && endpoint.fragment().is_none()
}

fn valid_sftp_endpoint(endpoint: &str) -> bool {
    let authority = endpoint.strip_prefix("ssh://").unwrap_or(endpoint);
    if !authority
        .as_bytes()
        .first()
        .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'[')
        || !authority
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b':' | b'[' | b']'))
    {
        return false;
    }
    Url::parse(&format!("ssh://{authority}"))
        .is_ok_and(|url| url.host_str().is_some() && url.port() != Some(0))
}

fn valid_sftp_root(root: &str) -> bool {
    root.strip_prefix('/').is_some_and(|path| {
        path.split('/').all(|segment| {
            !segment.is_empty()
                && segment
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        })
    })
}

fn valid_bucket(bucket: &str) -> bool {
    (3..=63).contains(&bucket.len())
        && bucket
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !bucket.starts_with('-')
        && !bucket.ends_with('-')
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
