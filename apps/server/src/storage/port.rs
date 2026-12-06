use std::time::Duration;

use wire::cloud as w;

use crate::{
    domain::{App, Change, Key, Operation, Project, Result},
    identity::Actor,
};

#[async_trait::async_trait]
pub trait ControlStore: Send + Sync {
    /// Authorize, deduplicate and record the mutation together with its quota and outbox changes.
    async fn accept(
        &self,
        actor: &Actor,
        project: Project,
        key: Key<'_>,
        change: Change,
    ) -> Result<w::OperationReceipt>;
    async fn app(&self, actor: &Actor, project: Project, app: App) -> Result<w::App>;
    async fn operation(
        &self,
        actor: &Actor,
        project: Project,
        operation: Operation,
    ) -> Result<w::Operation>;
    async fn events(
        &self,
        actor: &Actor,
        project: Project,
        operation: Operation,
        after: u32,
    ) -> Result<w::EventPage>;
    async fn discover(&self, actor: &Actor, action: &str) -> Result<bool>;
}

pub struct Job {
    pub project: i64,
    pub operation: i64,
    pub app: i64,
    pub attempt: i32,
    pub generation: u32,
    pub image: String,
    pub replicas: u32,
    pub delete: bool,
    pub provider_started: bool,
    pub reconciling: bool,
}

pub struct ResourceCompletion {
    pub state: w::ResourceState,
    pub external_ref: Option<String>,
}

pub struct JobCompletion {
    pub state: w::OperationState,
    pub failure: Option<w::FailureCode>,
    pub resource: Option<ResourceCompletion>,
    pub provider_started: bool,
    pub retry_after: Duration,
}

#[async_trait::async_trait]
pub trait JobStore: Send + Sync {
    /// Claim one due job and return its committed attempt as a fencing token.
    async fn claim(&self, instance: &str, lease_for: Duration) -> Result<Option<Job>>;
    /// Persist the result and outbox atomically under the same lease and generation.
    /// A completion from an expired or superseded claim has no effect.
    async fn finish(&self, job: Job, completion: JobCompletion) -> Result<()>;
}
