use crate::domain::Result;
use crate::identity::AccountActor;
use crate::pagination::PageRequest;
use serde::Serialize;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Backend {
    Sftp,
    S3,
}

impl Backend {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "sftp" => Some(Self::Sftp),
            "s3" => Some(Self::S3),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sftp => "sftp",
            Self::S3 => "s3",
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAreaSummary {
    pub id: String,
    pub name: String,
    pub backend: Backend,
    pub quota_bytes: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    pub status: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAreaPage {
    pub items: Vec<FileAreaSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Trusted operator references for an existing placement.
pub struct FileAreaRegistration<'a> {
    pub workspace: i64,
    pub name: &'a str,
    pub target: FileAreaTarget<'a>,
    pub root: &'a str,
    pub credential_ref: &'a str,
    pub quota_bytes: i64,
}

#[derive(Clone, Copy)]
pub enum FileAreaTarget<'a> {
    Instance {
        name: &'a str,
        backend: Option<&'a str>,
    },
    Purpose(&'a str),
}

#[async_trait::async_trait]
pub trait FileAreaStore: Send + Sync {
    async fn list_file_areas(
        &self,
        account: &AccountActor,
        workspace: i64,
        page: PageRequest,
        request_id: &str,
    ) -> Result<FileAreaPage>;
    async fn get_file_area(
        &self,
        account: &AccountActor,
        workspace: i64,
        area: i64,
        request_id: &str,
    ) -> Result<FileAreaSummary>;
}
