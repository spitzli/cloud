use crate::domain::App;
use crate::domain::Project;
use crate::domain::Result;
use crate::identity::Actor;

#[derive(PartialEq, Eq)]
pub struct LogTarget {
    pub provider: String,
    pub generation: u32,
}

#[async_trait::async_trait]
pub trait WorkloadLogStore: Send + Sync {
    async fn workload_log_target(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
        access: Option<(&str, &str)>,
    ) -> Result<LogTarget>;
}
