use crate::domain::Project;
use crate::domain::Result;
use crate::github_reporting::ReportTarget;

#[derive(Clone, Copy, Debug)]
pub enum ReportKind {
    Check,
    Deployment,
}

pub struct ReportJob {
    pub project: Project,
    pub build: i64,
    pub commit: String,
    pub kind: ReportKind,
    pub state: i32,
    pub remote_id: Option<i64>,
    pub fence: i64,
}

#[async_trait::async_trait]
pub trait ReportStore: Send + Sync {
    async fn claim(&self, project: Project, target: &ReportTarget) -> Result<Option<ReportJob>>;
    async fn complete(&self, job: &ReportJob, remote_id: Option<i64>) -> Result<bool>;
}
