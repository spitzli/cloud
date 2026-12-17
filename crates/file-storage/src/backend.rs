//! Backend-independent file identities, authorization and streaming contracts.
use async_trait::async_trait;
use bytes::Bytes;
use futures_util::Stream;
use http::{HeaderMap, Method};
use spitzli_domain::{Error, Result, identity::Actor};
use std::{
    fmt,
    pin::Pin,
    time::{Duration, SystemTime},
};
use url::Url;
use wire::cloud::FailureCode;

/// Upload leases and signed transfers must use the same lifetime.
pub const SIGNED_TTL: Duration = Duration::from_secs(60);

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

    pub fn generate() -> Result<Self> {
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

    pub fn scope(&self) -> FileScope {
        self.scope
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

/// Object storage operations required by the file service. Implementations own
/// their I/O limits; a write permit reserves capacity before a record starts writing.
#[async_trait]
pub trait FileBackend: Send + Sync {
    type WritePermit: Send;

    /// Bound for outstanding proxy writes, including cancelled callers, before cleanup.
    fn proxy_drain(&self) -> Duration;
    /// Bound after signed expiry for admitted writes and clock skew; None disables direct transfer.
    fn ingress_drain(&self) -> Option<Duration>;
    fn write_permit(&self) -> Result<Self::WritePermit>;
    /// Sign a create-only upload with an enforced byte length and SIGNED_TTL lifetime.
    async fn sign_put(&self, id: FileId, bytes: u64) -> Result<SignedTransfer>;
    async fn sign_get(&self, id: FileId) -> Result<SignedTransfer>;
    async fn size(&self, id: FileId) -> Result<u64>;
    /// Success confirms the object is absent; failure keeps its quota reserved.
    async fn delete(&self, id: FileId) -> Result<()>;
    async fn read(&self, id: FileId) -> Result<FileBody>;
    /// Enforce the expected length; errors may leave bytes for the cleanup worker.
    async fn write(
        &self,
        permit: Self::WritePermit,
        id: FileId,
        expected: u64,
        body: FileBody,
    ) -> Result<()>;
}
