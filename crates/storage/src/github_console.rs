use crate::domain::App;
use crate::domain::Project;
use crate::domain::Result;
use crate::github_reporting::ReportTarget;
use crate::identity::Actor;

pub struct ConsoleTarget<'a> {
    pub project: Project,
    pub app: App,
    pub reporting: &'a ReportTarget,
}

pub struct ConsoleFlow<'a> {
    pub state_hash: &'a str,
    pub session_hash: &'a str,
}

#[async_trait::async_trait]
pub trait GithubConsoleStore: Send + Sync {
    async fn github_console_link_target(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
    ) -> Result<ConsoleTarget<'_>>;
    async fn github_console_linked(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
    ) -> Result<(bool, u64)>;
    async fn begin_github_console_link(
        &self,
        actor: &Actor,
        target: &ConsoleTarget<'_>,
        flow: &ConsoleFlow<'_>,
        verifier: &str,
        request: &str,
    ) -> Result<()>;
    async fn claim_github_console_link(
        &self,
        actor: &Actor,
        target: &ConsoleTarget<'_>,
        flow: &ConsoleFlow<'_>,
    ) -> Result<(String, String)>;
    async fn confirm_github_console_link(
        &self,
        actor: &Actor,
        target: &ConsoleTarget<'_>,
        flow: &ConsoleFlow<'_>,
    ) -> Result<()>;
    async fn unlink_github_console(
        &self,
        actor: &Actor,
        target: &ConsoleTarget<'_>,
        request: &str,
    ) -> Result<()>;
}
