use crate::builds::BuildAttemptLog;
use crate::builds::BuildClaim;
use crate::domain::App;
use crate::domain::Project;
use crate::domain::Result;
use wire::cloud as w;
use wire::cloud::FailureCode;

pub struct WebhookDelivery<'a> {
    pub integration: &'a str,
    pub id: &'a str,
    pub payload_sha256: &'a str,
    pub traceparent: Option<&'a str>,
}

#[async_trait::async_trait]
pub trait BuildStore: Send + Sync {
    fn webhook(
        &self,
        project: Project,
        integration: &str,
    ) -> Option<&crate::builds::WebhookBinding>;
    async fn enqueue_webhook_build(
        &self,
        project: Project,
        app: App,
        commit: &str,
        delivery: WebhookDelivery<'_>,
    ) -> Result<Option<w::AppBuild>>;
    async fn finish_build(
        &self,
        claim: &BuildClaim,
        result: std::result::Result<String, FailureCode>,
        logs: Option<BuildAttemptLog>,
    ) -> Result<()>;
}

#[async_trait::async_trait]
pub trait BuildQueue: Send + Sync {
    async fn claim_build(&self, projects: &[i64]) -> Result<Option<BuildClaim>>;
}
