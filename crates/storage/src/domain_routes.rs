use crate::domain::Result;
use wire::hosting::DomainRoute;
use wire::hosting::DomainRouteState;

pub struct RouteWork {
    pub intent: DomainRoute,
    pub challenge: Option<String>,
    pub publishable: bool,
    pub assignment: i64,
    pub project: i64,
    pub attempt: i64,
    pub active: bool,
    pub pause_reason: Option<String>,
}

#[async_trait::async_trait]
pub trait DomainRouteStore: Send + Sync {
    async fn claim(&self, instance: &str) -> Result<Option<RouteWork>>;
    async fn pause_unverified(&self, work: &RouteWork) -> Result<()>;
    async fn finish(
        &self,
        work: &RouteWork,
        observed: DomainRouteState,
        request: &str,
    ) -> Result<()>;
}
