use crate::domain::App;
use crate::domain::Build;
use crate::domain::Project;
use crate::domain::Result;
use crate::identity::Actor;
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildLogView {
    pub request_id: String,
    pub finished: bool,
    pub text: Option<String>,
    pub truncated: bool,
}

#[async_trait::async_trait]
pub trait BuildLogStore: Send + Sync {
    async fn read_build_log(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
        build: Build,
        request_id: String,
    ) -> Result<BuildLogView>;
}
