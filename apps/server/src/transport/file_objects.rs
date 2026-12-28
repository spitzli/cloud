//! Account-scoped file operations. Provider I/O runs outside database transactions.

use std::{
    path::{Path as FsPath, PathBuf},
    sync::Arc,
    time::Duration,
};

use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{Path, Query, Request, State, rejection::QueryRejection},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use futures_util::{StreamExt, TryStreamExt};
use opendal_file_provider::{OpenDalBackend, S3Client};
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use sha2::{Digest, Sha256};
use spitzli_file_storage::{FileBackend, FileBody, FileId};
use tokio::{
    sync::{Semaphore, watch},
    time::{Instant, timeout},
};
use wire::cloud::FailureCode;

use super::{accounts::request_id, http::HttpResult};
use crate::{
    domain::{Error, Result},
    identity::{AccountActor, Identity},
    storage::file_objects::{
        FileAccess, FileCleanupStore, FileObject, FileObjectStore, FilePlacement, UploadAdmission,
    },
};

const AREAS: &str = "/v1/account/workspaces/{workspace}/file-areas/{area}/files";
const OBJECT: &str = "/v1/account/workspaces/{workspace}/file-areas/{area}/files/{file}";
const CONTENT: &str = "/v1/account/workspaces/{workspace}/file-areas/{area}/files/{file}/content";
const NAME_HEADER: &str = "x-spitzli-file-name";
const SIZE_HEADER: &str = "x-spitzli-file-size";
const DIGEST_HEADER: &str = "x-spitzli-content-sha256";
const MAX_FILE_BYTES: i64 = 64 * 1024 * 1024;
const MAX_CHUNK: usize = 256 * 1024;
const TRANSFER_BUDGET: Duration = Duration::from_secs(110);
const CHECK_INTERVAL: Duration = Duration::from_secs(1);
const CHECK_BUDGET: Duration = Duration::from_secs(2);

#[derive(Clone)]
struct Files {
    store: Arc<dyn FileObjectStore>,
    identity: Identity,
    secrets: Arc<FsPath>,
    s3: S3Client,
    transfers: Arc<Semaphore>,
}

pub fn router(
    store: Arc<dyn FileObjectStore>,
    identity: Identity,
    secrets: PathBuf,
) -> Result<Router> {
    Ok(Router::new()
        .route(AREAS, get(list).post(upload))
        .route(OBJECT, get(metadata).delete(remove))
        .route(CONTENT, get(download))
        .layer(middleware::from_fn(correlation))
        .with_state(Files {
            store,
            identity,
            secrets: Arc::from(secrets),
            s3: S3Client::new()?,
            transfers: Arc::new(Semaphore::new(16)),
        }))
}

#[derive(Clone)]
struct Correlation(String);

async fn correlation(mut request: Request, next: Next) -> HttpResult<Response> {
    let correlation = request_id()?;
    request
        .extensions_mut()
        .insert(Correlation(correlation.clone()));
    let mut response = next.run(request).await;
    response.headers_mut().insert(
        "x-request-id",
        HeaderValue::from_str(&correlation).map_err(|_| FailureCode::Unavailable)?,
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

struct Access {
    account: AccountActor,
    workspace: i64,
    area: i64,
    request_id: String,
}

impl Access {
    async fn new(
        identity: &Identity,
        headers: &HeaderMap,
        workspace: &str,
        area: &str,
        correlation: Correlation,
    ) -> Result<Self> {
        Ok(Self {
            account: identity.account(headers).await?,
            workspace: id(workspace, "workspace")?,
            area: id(area, "area")?,
            request_id: correlation.0,
        })
    }

    fn db(&self) -> FileAccess<'_> {
        FileAccess {
            account: &self.account,
            workspace: self.workspace,
            area: self.area,
            request_id: &self.request_id,
        }
    }
}

fn id(raw: &str, field: &'static str) -> Result<i64> {
    wire::id::parse(raw).ok_or_else(|| Error::invalid(field))
}

fn file_id(raw: &str) -> Result<FileId> {
    let parsed = FileId::parse(raw)?;
    if parsed.to_string() != raw {
        return Err(Error::invalid("fileId"));
    }
    Ok(parsed)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    after: Option<String>,
    #[serde(rename = "pageSize")]
    page_size: Option<u32>,
}

async fn list(
    State(files): State<Files>,
    Extension(correlation): Extension<Correlation>,
    Path((workspace, area)): Path<(String, String)>,
    headers: HeaderMap,
    query: std::result::Result<Query<Cursor>, QueryRejection>,
) -> HttpResult<Response> {
    let access = Access::new(&files.identity, &headers, &workspace, &area, correlation).await?;
    let Query(query) = query.map_err(|_| Error::invalid("query"))?;
    if let Some(after) = query.after.as_deref() {
        file_id(after)?;
    }
    let page = files
        .store
        .list_files(
            access.db(),
            spitzli_storage::pagination::PageRequest::new(query.after.as_deref(), query.page_size)?,
        )
        .await?;
    Ok((StatusCode::OK, Json(page)).into_response())
}

async fn metadata(
    State(files): State<Files>,
    Extension(correlation): Extension<Correlation>,
    Path((workspace, area, file)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> HttpResult<Response> {
    let access = Access::new(&files.identity, &headers, &workspace, &area, correlation).await?;
    file_id(&file)?;
    let object = files.store.get_file(access.db(), &file).await?;
    Ok((StatusCode::OK, Json(object)).into_response())
}

async fn remove(
    State(files): State<Files>,
    Extension(correlation): Extension<Correlation>,
    Path((workspace, area, file)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> HttpResult<Response> {
    let access = Access::new(&files.identity, &headers, &workspace, &area, correlation).await?;
    file_id(&file)?;
    files.store.delete_file(access.db(), &file).await?;
    Ok(StatusCode::ACCEPTED.into_response())
}

struct UploadHeaders {
    key: String,
    name: String,
    size: i64,
    sha256: String,
}

fn single_header<'a>(
    headers: &'a HeaderMap,
    name: &'static str,
    field: &'static str,
) -> Result<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values
        .next()
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| Error::invalid(field))?;
    if values.next().is_some() {
        return Err(Error::invalid(field));
    }
    Ok(value)
}

fn upload_headers(headers: &HeaderMap) -> Result<UploadHeaders> {
    if single_header(headers, "content-type", "contentType")? != "application/octet-stream" {
        return Err(Error::invalid("contentType"));
    }
    let raw = single_header(headers, NAME_HEADER, "name")?;
    if raw.len() > 768 {
        return Err(Error::invalid("name"));
    }
    let name = percent_decode_str(raw)
        .decode_utf8()
        .map_err(|_| Error::invalid("name"))?;
    if !(1..=255).contains(&name.len())
        || name.trim() != name
        || name == "."
        || name == ".."
        || name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
    {
        return Err(Error::invalid("name"));
    }
    let size = id(
        single_header(headers, SIZE_HEADER, "sizeBytes")?,
        "sizeBytes",
    )?;
    if size > MAX_FILE_BYTES {
        return Err(Error::invalid("sizeBytes"));
    }
    if headers.contains_key(header::CONTENT_LENGTH)
        && id(
            single_header(headers, "content-length", "contentLength")?,
            "contentLength",
        )? != size
    {
        return Err(Error::invalid("contentLength"));
    }
    let sha256 = single_header(headers, DIGEST_HEADER, "sha256")?;
    if sha256.len() != 64
        || !sha256
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(Error::invalid("sha256"));
    }
    let key = single_header(headers, "idempotency-key", "idempotencyKey")?;
    if !(1..=128).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(Error::invalid("idempotencyKey"));
    }
    Ok(UploadHeaders {
        key: key.to_owned(),
        name: name.into_owned(),
        size,
        sha256: sha256.to_owned(),
    })
}

async fn upload(
    State(files): State<Files>,
    Extension(correlation): Extension<Correlation>,
    Path((workspace, area)): Path<(String, String)>,
    request: Request,
) -> HttpResult<Response> {
    let (parts, body) = request.into_parts();
    let access = Arc::new(
        Access::new(
            &files.identity,
            &parts.headers,
            &workspace,
            &area,
            correlation,
        )
        .await?,
    );
    let intent = upload_headers(&parts.headers)?;
    let _transfer = files
        .transfers
        .clone()
        .try_acquire_owned()
        .map_err(|_| Error::from(FailureCode::Busy))?;
    let admission = files
        .store
        .reserve_file(
            access.db(),
            &intent.key,
            &intent.name,
            intent.size,
            &intent.sha256,
        )
        .await?;
    let (file, placement, lease) = match admission {
        UploadAdmission::Committed(file) => return Ok((StatusCode::OK, Json(file)).into_response()),
        UploadAdmission::Write {
            file,
            placement,
            lease,
        } => (file, placement, lease),
    };
    let result = timeout(TRANSFER_BUDGET, async {
        let backend = backend(placement, &files.secrets, &files.s3).await?;
        let permit = backend.write_permit()?;
        let id = file_id(&file.id)?;
        let checked = file_body(
            files.store.clone(),
            access.clone(),
            file.id.clone(),
            Box::pin(
                body.into_data_stream()
                    .map_err(|_| Error::invalid("bodyLength")),
            ),
            intent.size as u64,
            Some((lease.clone(), intent.sha256)),
        );
        backend.write(permit, id, intent.size as u64, checked).await
    })
    .await
    .unwrap_or_else(|_| Err(FailureCode::OutcomeUnknown.into()));
    if let Err(error) = result {
        // The persisted lease also covers a cancelled client or Core crash.
        let _ = timeout(
            CHECK_BUDGET,
            files.store.abandon_file(access.db(), &file.id, &lease),
        )
        .await;
        return Err(error.into());
    }
    let object = files
        .store
        .commit_file(access.db(), &file.id, &lease)
        .await?;
    Ok((StatusCode::CREATED, Json(object)).into_response())
}

async fn download(
    State(files): State<Files>,
    Extension(correlation): Extension<Correlation>,
    Path((workspace, area, file)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> HttpResult<Response> {
    let access =
        Arc::new(Access::new(&files.identity, &headers, &workspace, &area, correlation).await?);
    let id = file_id(&file)?;
    let _transfer = files
        .transfers
        .clone()
        .try_acquire_owned()
        .map_err(|_| Error::from(FailureCode::Busy))?;
    let (object, placement) = files.store.read_file(access.db(), &file).await?;
    let size: u64 = size(&object)?;
    let backend = backend(placement, &files.secrets, &files.s3).await?;
    let source = backend.read(id).await?;
    let checked = file_body(files.store, access.clone(), file, source, size, None);
    let stream = async_stream::stream! {
        let _transfer = _transfer;
        futures_util::pin_mut!(checked);
        while let Some(chunk) = checked.next().await {
            yield chunk;
        }
    };
    let mut response = Body::from_stream(stream).into_response();
    let headers = response.headers_mut();
    let name = utf8_percent_encode(&object.name, NON_ALPHANUMERIC);
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    let disposition = HeaderValue::from_str(&format!("attachment; filename*=UTF-8''{name}"))
        .map_err(|_| Error::from(FailureCode::Unavailable))?;
    headers.insert(header::CONTENT_DISPOSITION, disposition);
    Ok(response)
}

fn size(file: &FileObject) -> Result<u64> {
    file.size_bytes
        .parse()
        .ok()
        .filter(|size| (1..=MAX_FILE_BYTES as u64).contains(size))
        .ok_or_else(|| FailureCode::Unavailable.into())
}

fn file_body(
    store: Arc<dyn FileObjectStore>,
    access: Arc<Access>,
    file: String,
    mut source: FileBody,
    expected: u64,
    upload: Option<(String, String)>,
) -> FileBody {
    Box::pin(async_stream::try_stream! {
        let mut recheck = Instant::now();
        let mut received = 0u64;
        let mut hash = upload.as_ref().map(|_| Sha256::new());
        while let Some(chunk) = source.next().await {
            let mut chunk = chunk?;
            received += chunk.len() as u64;
            if received > expected {
                Err(Error::invalid("bodyLength"))?;
            }
            if let Some(hash) = &mut hash {
                hash.update(&chunk);
            }
            while !chunk.is_empty() {
                access.account.actor().require_active()?;
                if Instant::now() >= recheck {
                    timeout(CHECK_BUDGET, async {
                        match &upload {
                            Some((lease, _)) => store.check_file_upload(access.db(), &file, lease).await,
                            None => store.check_file_read(access.db(), &file).await,
                        }
                    }).await.map_err(|_| FailureCode::Unavailable)??;
                    recheck = Instant::now() + CHECK_INTERVAL;
                }
                let length = chunk.len().min(MAX_CHUNK);
                yield chunk.split_to(length);
            }
        }
        if received != expected {
            Err(Error::invalid("bodyLength"))?;
        }
        if let Some((hash, (_, digest))) = hash.zip(upload)
            && hex::encode(hash.finalize()) != digest
        {
            Err(Error::invalid("sha256"))?;
        }
    })
}

async fn backend(
    placement: FilePlacement,
    secrets: &FsPath,
    s3: &S3Client,
) -> Result<OpenDalBackend> {
    let s3 = s3.clone();
    let directory = secrets.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut registry = placement
            .managed_config
            .ok_or(FailureCode::OfferingUnavailable)?;
        registry
            .validate_for_database()
            .map_err(|_| FailureCode::OfferingUnavailable)?;
        registry
            .resolve_paths(&directory)
            .map_err(|_| FailureCode::OfferingUnavailable)?;
        if registry
            .placement_kind(
                &placement.backend_instance,
                &placement.assigned_root,
                &placement.credential_ref,
            )
            .map_err(|_| FailureCode::OfferingUnavailable)?
            != placement.backend
        {
            return Err(FailureCode::OfferingUnavailable.into());
        }
        OpenDalBackend::from_registry(
            &registry,
            &placement.backend_instance,
            &placement.assigned_root,
            &placement.credential_ref,
            &s3,
        )
    })
    .await
    .map_err(|_| FailureCode::Unavailable)?
}

pub async fn run_cleanup(
    store: impl FileCleanupStore,
    secrets: PathBuf,
    mut stop: watch::Receiver<()>,
) -> anyhow::Result<()> {
    let s3 = S3Client::new().map_err(|_| anyhow::anyhow!("S3 client unavailable"))?;
    loop {
        let job = tokio::select! {
            biased;
            _ = stop.changed() => break,
            result = store.claim_file_cleanup() => result?,
        };
        let Some(job) = job else {
            tokio::select! {
                _ = stop.changed() => break,
                _ = tokio::time::sleep(Duration::from_secs(1)) => continue,
            }
        };
        let operation = timeout(Duration::from_secs(25), async {
            let backend = backend(job.placement.clone(), &secrets, &s3).await?;
            let id = file_id(&job.id)?;
            backend.delete(id).await?;
            match backend.size(id).await {
                Err(error) if error.code == FailureCode::NotFound => Ok(()),
                Err(error) => Err(error),
                Ok(_) => Err(FailureCode::ProviderFailed.into()),
            }
        })
        .await
        .unwrap_or_else(|_| Err(FailureCode::Unavailable.into()));
        match operation {
            Ok(()) => store.finish_file_cleanup(&job).await?,
            Err(error) => {
                tracing::warn!(request_id = %job.request_id, workspace = job.workspace, area = job.area, file = %job.id, failure = %error, "file cleanup will retry");
                store.fail_file_cleanup(&job).await?;
            }
        }
    }
    Ok(())
}
