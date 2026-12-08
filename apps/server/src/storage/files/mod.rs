//! Isolated Core file prototype. No runtime routes or worker schedules register this module.
mod backend;

pub use backend::{BackendConfig, DirectTransferConfig};

use std::{
    collections::HashMap,
    fmt,
    fs::File,
    io::Read as _,
    os::unix::fs::MetadataExt as _,
    path::Path,
    pin::Pin,
    time::{Duration, SystemTime},
};

use async_trait::async_trait;
use axum::{
    body::Bytes,
    http::{HeaderMap, Method},
};
use futures_util::{Stream, StreamExt};
use tokio::{
    sync::{Mutex, MutexGuard},
    time::Instant,
};
use url::Url;
use wire::cloud::FailureCode;

use self::backend::{Backend, PROXY_DRAIN, SIGNED_TTL};
use crate::{
    domain::{Error, Result},
    identity::Actor,
    storage::file_config::{FileBackend, FileStorageConfig},
};

const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_RECORDS: usize = 1024;
const MAX_PENDING_PER_PRINCIPAL: usize = 8;
const CONFIRM_GRACE: Duration = Duration::from_secs(60);
const CLEANUP_RETRY: Duration = Duration::from_secs(30);
const REPLAY_RETENTION: Duration = Duration::from_secs(600);

pub type FileBody = Pin<Box<dyn Stream<Item = Result<Bytes>> + Send>>;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct FileScope {
    pub workspace: u64,
    pub area: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct FileId(u128);

impl FileId {
    pub fn parse(raw: &str) -> Result<Self> {
        if raw.len() != 32 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Error::invalid("fileId"));
        }
        u128::from_str_radix(raw, 16)
            .map(Self)
            .map_err(|_| Error::invalid("fileId"))
    }

    fn generate() -> Result<Self> {
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).map_err(|_| FailureCode::Unavailable)?;
        Ok(Self(u128::from_be_bytes(bytes)))
    }
}

impl fmt::Display for FileId {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(out, "{:032x}", self.0)
    }
}

#[derive(Clone, Copy)]
pub struct FileRequest {
    scope: FileScope,
    id: FileId,
}

impl FileRequest {
    pub fn new(scope: FileScope) -> Result<Self> {
        Ok(Self {
            scope,
            id: FileId::generate()?,
        })
    }

    pub fn request_id(&self) -> String {
        self.id.to_string()
    }
}

#[derive(Clone, Copy)]
pub enum FileAction {
    Read,
    Write,
}

/// A Core caller must resolve an active principal and a live, area-scoped grant.
#[async_trait]
pub trait FileAuthorizer: Send + Sync {
    async fn authorize(&self, actor: &Actor, scope: FileScope, action: FileAction) -> Result<i64>;
}

#[derive(PartialEq, Eq)]
pub struct FileCapabilities {
    pub direct_transfer: bool,
}

#[derive(Clone)]
pub struct SignedTransfer {
    pub method: Method,
    pub url: Url,
    /// Send these with the request. Browser PUT uses a fixed-size File or Blob.
    pub headers: HeaderMap,
    pub expires_at: SystemTime,
    pub content_length: Option<u64>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum UploadMode {
    Proxy,
    Direct,
}

pub struct Upload {
    pub id: FileId,
    pub put: Option<SignedTransfer>,
    pub committed: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Pending,
    Writing,
    Aborted,
    Committed,
    Reaped(Instant),
}

struct Record {
    owner: i64,
    size: u64,
    mode: UploadMode,
    phase: Phase,
    put: Option<SignedTransfer>,
    expires: Instant,
    confirm_by: Instant,
    cleanup_at: Instant,
}

impl Record {
    fn receipt(&self, id: FileId) -> Upload {
        Upload {
            id,
            put: self.put.clone(),
            committed: self.phase == Phase::Committed,
        }
    }

    fn abort(&mut self) {
        self.phase = Phase::Aborted;
        self.put = None;
    }

    fn pending_direct(&self, now: Instant) -> Result<()> {
        if self.mode == UploadMode::Direct && self.phase == Phase::Pending && now < self.confirm_by
        {
            Ok(())
        } else {
            Err(FailureCode::StaleGeneration.into())
        }
    }
}

#[derive(Default)]
struct State {
    accounted: u64,
    records: HashMap<FileId, Record>,
    replays: HashMap<(i64, String), FileId>,
}

impl State {
    fn owned(&mut self, id: FileId, principal: i64) -> Result<&mut Record> {
        self.records
            .get_mut(&id)
            .filter(|record| record.owner == principal)
            .ok_or(FailureCode::NotFound.into())
    }

    fn expire_replays(&mut self, now: Instant) {
        self.records.retain(
            |_, record| !matches!(record.phase, Phase::Reaped(at) if now >= at + REPLAY_RETENTION),
        );
        self.replays.retain(|_, id| self.records.contains_key(id));
    }
}

pub struct FileArea {
    scope: FileScope,
    quota: u64,
    backend: Backend,
    auth: Box<dyn FileAuthorizer>,
    // shortcut: single-process state and bounded receipts, replace with the Core store before activation.
    state: Mutex<State>,
    reaping: Mutex<()>,
}

impl FileArea {
    pub fn new(
        scope: FileScope,
        quota: u64,
        config: BackendConfig<'_>,
        auth: Box<dyn FileAuthorizer>,
    ) -> Result<Self> {
        if scope.workspace == 0 || scope.area == 0 || quota == 0 {
            return Err(Error::invalid("fileArea"));
        }
        Ok(Self {
            scope,
            quota,
            backend: Backend::new(config)?,
            auth,
            state: Mutex::default(),
            reaping: Mutex::default(),
        })
    }

    pub fn from_registry(
        scope: FileScope,
        quota: u64,
        registry: &FileStorageConfig,
        instance: &str,
        root: &str,
        credential_ref: &str,
        auth: Box<dyn FileAuthorizer>,
    ) -> Result<Self> {
        let backend = registry
            .placement(instance, root, credential_ref)
            .map_err(|_| FailureCode::OfferingUnavailable)?;
        match backend {
            FileBackend::Sftp {
                endpoint,
                credentials,
            } => {
                let entry = credentials
                    .get(credential_ref)
                    .ok_or(FailureCode::OfferingUnavailable)?;
                private_credential_file(&entry.key_file)?;
                Self::new(
                    scope,
                    quota,
                    BackendConfig::JailedSftp {
                        endpoint,
                        user: &entry.user,
                        key_file: &entry.key_file,
                        root,
                    },
                    auth,
                )
            }
            FileBackend::S3 {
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
                Self::new(
                    scope,
                    quota,
                    BackendConfig::S3 {
                        endpoint,
                        bucket,
                        region,
                        root,
                        access_key: &access_key,
                        secret_key: &secret_key,
                        direct,
                    },
                    auth,
                )
            }
        }
    }

    pub fn capabilities(&self) -> FileCapabilities {
        FileCapabilities {
            direct_transfer: self.backend.ingress_drain().is_some(),
        }
    }

    pub async fn begin(
        &self,
        actor: &Actor,
        request: FileRequest,
        key: &str,
        size: u64,
        mode: UploadMode,
    ) -> Result<Upload> {
        self.run(
            actor,
            request,
            FileAction::Write,
            "begin",
            |principal| async move {
                if !(1..=128).contains(&key.len()) || !(1..=MAX_FILE_BYTES).contains(&size) {
                    return Err(Error::invalid("upload"));
                }
                let mut state = self.lock()?;
                state.expire_replays(Instant::now());
                let replay_key = (principal, key.to_owned());
                if let Some(&id) = state.replays.get(&replay_key) {
                    let record = &state.records[&id];
                    if record.size != size || record.mode != mode {
                        return Err(FailureCode::IdempotencyConflict.into());
                    }
                    if record.phase == Phase::Committed
                        || (record.phase == Phase::Pending && Instant::now() < record.expires)
                    {
                        return Ok(record.receipt(id));
                    }
                    return Err(FailureCode::StaleGeneration.into());
                }
                if state.records.len() >= MAX_RECORDS {
                    return Err(FailureCode::Busy.into());
                }
                let pending = state
                    .records
                    .values()
                    .filter(|record| {
                        record.owner == principal
                            && matches!(
                                record.phase,
                                Phase::Pending | Phase::Writing | Phase::Aborted
                            )
                    })
                    .count();
                if pending >= MAX_PENDING_PER_PRINCIPAL {
                    return Err(FailureCode::Busy.into());
                }
                let accounted = state
                    .accounted
                    .checked_add(size)
                    .filter(|bytes| *bytes <= self.quota)
                    .ok_or(FailureCode::QuotaExhausted)?;
                let id = FileId::generate()?;
                if state.records.contains_key(&id) {
                    return Err(FailureCode::Unavailable.into());
                }
                let (put, drain) = match mode {
                    UploadMode::Proxy => (None, PROXY_DRAIN),
                    UploadMode::Direct => {
                        let drain = self
                            .backend
                            .ingress_drain()
                            .ok_or(FailureCode::OfferingUnavailable)?;
                        (
                            Some(self.backend.sign_put(id, size).await?),
                            drain.max(CONFIRM_GRACE),
                        )
                    }
                };
                let expires = Instant::now() + SIGNED_TTL;
                let record = Record {
                    owner: principal,
                    size,
                    mode,
                    phase: Phase::Pending,
                    put,
                    expires,
                    confirm_by: expires + CONFIRM_GRACE,
                    cleanup_at: expires + drain,
                };
                let upload = record.receipt(id);
                state.records.insert(id, record);
                state.replays.insert(replay_key, id);
                state.accounted = accounted;
                Ok(upload)
            },
        )
        .await
    }

    pub async fn complete(&self, actor: &Actor, request: FileRequest, id: FileId) -> Result<()> {
        self.run(
            actor,
            request,
            FileAction::Write,
            "complete",
            |principal| async move {
                {
                    let mut state = self.lock()?;
                    let record = state.owned(id, principal)?;
                    if record.mode != UploadMode::Direct {
                        return Err(Error::invalid("uploadMode"));
                    }
                    if record.phase == Phase::Committed {
                        return Ok(());
                    }
                    record.pending_direct(Instant::now())?;
                }
                let observed = self.backend.size(id).await?;
                let mut state = self.lock()?;
                let record = state.owned(id, principal)?;
                if record.phase == Phase::Committed {
                    return Ok(());
                }
                record.pending_direct(Instant::now())?;
                if observed != record.size {
                    record.abort();
                    return Err(Error::invalid("bodyLength"));
                }
                record.phase = Phase::Committed;
                record.put = None;
                Ok(())
            },
        )
        .await
    }

    pub async fn stream_upload(
        &self,
        actor: &Actor,
        request: FileRequest,
        id: FileId,
        body: FileBody,
    ) -> Result<()> {
        self.run(
            actor,
            request,
            FileAction::Write,
            "stream_upload",
            |principal| async move {
                let (size, permit) = {
                    let mut state = self.lock()?;
                    let record = state.owned(id, principal)?;
                    if record.mode != UploadMode::Proxy {
                        return Err(Error::invalid("uploadMode"));
                    }
                    if record.phase == Phase::Committed {
                        return Ok(());
                    }
                    if record.phase != Phase::Pending || Instant::now() >= record.expires {
                        return Err(FailureCode::StaleGeneration.into());
                    }
                    let permit = self.backend.write_permit()?;
                    record.phase = Phase::Writing;
                    (record.size, permit)
                };
                let result = self.backend.write(permit, id, size, body).await;
                let mut state = self.state.lock().await;
                let record = state.owned(id, principal)?;
                if record.phase != Phase::Writing {
                    return Err(FailureCode::StaleGeneration.into());
                }
                match result {
                    Ok(()) => record.phase = Phase::Committed,
                    Err(_) => record.abort(),
                }
                result
            },
        )
        .await
    }

    pub async fn abort(&self, actor: &Actor, request: FileRequest, id: FileId) -> Result<()> {
        self.run(
            actor,
            request,
            FileAction::Write,
            "abort",
            |principal| async move {
                let mut state = self.lock()?;
                let record = state.owned(id, principal)?;
                match record.phase {
                    Phase::Committed => Err(FailureCode::StaleGeneration.into()),
                    Phase::Reaped(_) => Ok(()),
                    _ => {
                        record.abort();
                        Ok(())
                    }
                }
            },
        )
        .await
    }

    pub async fn download_url(
        &self,
        actor: &Actor,
        request: FileRequest,
        id: FileId,
    ) -> Result<SignedTransfer> {
        self.run(
            actor,
            request,
            FileAction::Read,
            "sign_download",
            |_| async move {
                self.committed(id)?;
                self.backend.sign_get(id).await
            },
        )
        .await
    }

    pub async fn stream_download(
        &self,
        actor: &Actor,
        request: FileRequest,
        id: FileId,
    ) -> Result<FileBody> {
        self.run(
            actor,
            request,
            FileAction::Read,
            "open_download",
            |principal| async move {
                self.committed(id)?;
                let mut body = self.backend.read(id).await?;
                let audit = Audit {
                    request,
                    operation: "download_body",
                    principal: Some(principal),
                    outcome: "cancelled",
                };
                let stream: FileBody = Box::pin(async_stream::try_stream! {
                    let mut audit = audit;
                    while let Some(chunk) = body.next().await {
                        if let Err(error) = &chunk {
                            audit.outcome = error.code.as_str_name();
                        }
                        yield chunk?;
                    }
                    audit.outcome = "ok";
                });
                Ok(stream)
            },
        )
        .await
    }

    /// Execute one eligible cleanup step from the worker. A failed delete retains quota.
    pub async fn reap_one(&self, request: FileRequest) -> Result<bool> {
        self.reap_at(request, Instant::now()).await
    }

    async fn reap_at(&self, request: FileRequest, now: Instant) -> Result<bool> {
        if request.scope != self.scope {
            return Err(FailureCode::Forbidden.into());
        }
        let _worker = self.reaping.try_lock().map_err(|_| FailureCode::Busy)?;
        let id = {
            let mut state = self.lock()?;
            let Some((&id, record)) = state.records.iter_mut().find(|(_, record)| {
                record.cleanup_at <= now
                    && matches!(
                        record.phase,
                        Phase::Pending | Phase::Writing | Phase::Aborted
                    )
            }) else {
                return Ok(false);
            };
            record.abort();
            record.cleanup_at = now + CLEANUP_RETRY;
            id
        };
        let mut audit = Audit {
            request,
            operation: "reap_upload",
            principal: None,
            outcome: "cancelled",
        };
        let result = self.backend.delete(id).await;
        audit.result(&result);
        result?;
        let mut state = self.state.lock().await;
        let record = state.records.get_mut(&id).ok_or(FailureCode::NotFound)?;
        record.phase = Phase::Reaped(now);
        state.accounted -= record.size;
        Ok(true)
    }

    fn lock(&self) -> Result<MutexGuard<'_, State>> {
        self.state.try_lock().map_err(|_| FailureCode::Busy.into())
    }

    fn committed(&self, id: FileId) -> Result<()> {
        if self
            .lock()?
            .records
            .get(&id)
            .is_some_and(|record| record.phase == Phase::Committed)
        {
            Ok(())
        } else {
            Err(FailureCode::NotFound.into())
        }
    }

    async fn run<T, F: Future<Output = Result<T>>>(
        &self,
        actor: &Actor,
        request: FileRequest,
        action: FileAction,
        operation: &'static str,
        call: impl FnOnce(i64) -> F,
    ) -> Result<T> {
        let mut audit = Audit {
            request,
            operation,
            principal: None,
            outcome: "cancelled",
        };
        let scope = match action {
            FileAction::Read => "files.read",
            FileAction::Write => "files.write",
        };
        let result = async {
            actor.require_active()?;
            if request.scope != self.scope || !actor.permits(scope) {
                return Err(FailureCode::Forbidden.into());
            }
            let principal = self.auth.authorize(actor, self.scope, action).await?;
            audit.principal = Some(principal);
            actor.require_active()?;
            call(principal).await
        }
        .await;
        audit.result(&result);
        result
    }
}

struct Audit {
    request: FileRequest,
    operation: &'static str,
    principal: Option<i64>,
    outcome: &'static str,
}

impl Audit {
    fn result<T>(&mut self, result: &Result<T>) {
        self.outcome = result
            .as_ref()
            .map_or_else(|error| error.code.as_str_name(), |_| "ok");
    }
}

impl Drop for Audit {
    fn drop(&mut self) {
        tracing::info!(
            request_id = %self.request.id,
            workspace = self.request.scope.workspace,
            area = self.request.scope.area,
            principal = self.principal,
            operation = self.operation,
            outcome = self.outcome,
            "file access"
        );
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
mod tests;
