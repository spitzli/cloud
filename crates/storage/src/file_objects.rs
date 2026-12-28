//! Customer file metadata and provider cleanup. Placements and leases are internal.
use crate::pagination::PageRequest;
use crate::{domain::Result, identity::AccountActor};
use serde::Serialize;

#[derive(Clone, Copy)]
pub struct FileAccess<'a> {
    pub account: &'a AccountActor,
    pub workspace: i64,
    pub area: i64,
    pub request_id: &'a str,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileObject {
    pub id: String,
    pub name: String,
    pub size_bytes: String,
    pub sha256: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePage {
    pub items: Vec<FileObject>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Clone)]
pub struct FilePlacement {
    pub backend: String,
    pub backend_instance: String,
    pub assigned_root: String,
    pub credential_ref: String,
    pub managed_config: Option<spitzli_file_storage::config::FileStorageConfig>,
}

pub enum UploadAdmission {
    Write {
        file: FileObject,
        placement: FilePlacement,
        lease: String,
    },
    Committed(FileObject),
}

#[async_trait::async_trait]
pub trait FileObjectStore: Send + Sync {
    async fn reserve_file(
        &self,
        access: FileAccess<'_>,
        key: &str,
        name: &str,
        size: i64,
        sha256: &str,
    ) -> Result<UploadAdmission>;
    async fn check_file_upload(&self, access: FileAccess<'_>, id: &str, lease: &str) -> Result<()>;
    async fn commit_file(
        &self,
        access: FileAccess<'_>,
        id: &str,
        lease: &str,
    ) -> Result<FileObject>;
    async fn abandon_file(&self, access: FileAccess<'_>, id: &str, lease: &str) -> Result<()>;
    async fn list_files(
        &self,
        access: FileAccess<'_>,
        page: PageRequest<Option<&str>>,
    ) -> Result<FilePage>;
    async fn get_file(&self, access: FileAccess<'_>, id: &str) -> Result<FileObject>;
    async fn read_file(
        &self,
        access: FileAccess<'_>,
        id: &str,
    ) -> Result<(FileObject, FilePlacement)>;
    async fn check_file_read(&self, access: FileAccess<'_>, id: &str) -> Result<()>;
    async fn delete_file(&self, access: FileAccess<'_>, id: &str) -> Result<()>;
}

pub struct FileCleanup {
    pub workspace: i64,
    pub area: i64,
    pub id: String,
    pub placement: FilePlacement,
    pub lease: String,
    pub request_id: String,
}

#[async_trait::async_trait]
pub trait FileCleanupStore: Send + Sync {
    async fn claim_file_cleanup(&self) -> Result<Option<FileCleanup>>;
    async fn finish_file_cleanup(&self, claim: &FileCleanup) -> Result<()>;
    async fn fail_file_cleanup(&self, claim: &FileCleanup) -> Result<()>;
}

/// Safe to persist in plugin JSON records. A reference conveys no authority.
/// Host code must bind access to the currently approved workspace and area.
/// Streaming still runs through the Workspace File API and its chunk checks.
#[derive(Clone, Debug, serde::Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PluginFileRef {
    pub workspace: String,
    pub area: String,
    pub file: String,
    pub sha256: String,
}

impl PluginFileRef {
    pub async fn capture(
        store: &dyn FileObjectStore,
        access: FileAccess<'_>,
        id: &str,
    ) -> Result<Self> {
        access.account.actor().require_active()?;
        let file = store.get_file(access, id).await?;
        store.check_file_read(access, id).await?;
        Ok(Self {
            workspace: access.workspace.to_string(),
            area: access.area.to_string(),
            file: file.id,
            sha256: file.sha256,
        })
    }

    /// Check the caller and checksum afresh. Never return credentials, provider
    /// placement, or a cached signed transfer URL to a plugin.
    pub async fn resolve(
        &self,
        store: &dyn FileObjectStore,
        access: FileAccess<'_>,
    ) -> Result<FileObject> {
        use wire::cloud::FailureCode;
        access.account.actor().require_active()?;
        if wire::id::parse(&self.workspace) != Some(access.workspace)
            || wire::id::parse(&self.area) != Some(access.area)
        {
            return Err(FailureCode::Forbidden.into());
        }
        let current = store.get_file(access, &self.file).await?;
        if current.sha256 != self.sha256 || current.id != self.file {
            return Err(FailureCode::Forbidden.into());
        }
        store.check_file_read(access, &self.file).await?;
        Ok(current)
    }
}
