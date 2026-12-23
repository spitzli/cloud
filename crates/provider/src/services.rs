//! Private provider adapters. Mount only with PluginServer::add_gateway_service.
//! The caller supplies its trusted installation ID and the plugin's own backend.
use std::{sync::Arc, time::Duration};

use crate::queue::{Queue, validate_message};
use anyhow::ensure;
use cache::{Cache, Error};
use plugin_server::{
    auth::{self, InvocationContext, Scope, scope::Target},
    cache::CacheBinding,
};
use tokio::sync::Mutex;
use tonic::{Request, Response, Status};
use wire::{
    providers::{
        cache::v1::{Applied, Entry, Eviction, Read, Write, cache_server},
        runtime::v1::{Call, Change},
    },
    queue::{Confirmation, PublishRequest, publisher_server::Publisher},
};

/// Match the typed input to the authenticated, short-lived decision.
/// Resolve the resource in the returned scope before any provider I/O.
pub fn authorize<'a, T>(
    request: &'a Request<T>,
    installation: &str,
    action: &str,
    call: Option<&Call>,
) -> Result<&'a InvocationContext, Status> {
    let call = call.ok_or_else(|| Status::invalid_argument("missing call"))?;
    let scope = call
        .scope
        .as_ref()
        .ok_or_else(|| Status::invalid_argument("missing scope"))?;
    let ctx = auth::require(request, installation, action, scope, false)?;
    if call.installation_id != installation
        || call
            .context
            .as_ref()
            .is_none_or(|c| c.request_id != ctx.request_id)
        || !ctx.operation_id.is_empty()
    {
        return Err(Status::permission_denied("read binding mismatch"));
    }
    Ok(ctx)
}

/// Verify a stable provider operation ID, scope and correlation. The adapter
/// must separately enforce revision preconditions and idempotent execution.
pub fn authorize_change<'a, T>(
    request: &'a Request<T>,
    installation: &str,
    action: &str,
    change: Option<&Change>,
) -> Result<&'a InvocationContext, Status> {
    let change = change.ok_or_else(|| Status::invalid_argument("missing change"))?;
    let call = change
        .call
        .as_ref()
        .ok_or_else(|| Status::invalid_argument("missing call"))?;
    let scope = call
        .scope
        .as_ref()
        .ok_or_else(|| Status::invalid_argument("missing scope"))?;
    let ctx = auth::require(request, installation, action, scope, true)?;
    if call.installation_id != installation
        || call
            .context
            .as_ref()
            .is_none_or(|c| c.request_id != ctx.request_id)
        || change.operation_id != ctx.operation_id
    {
        return Err(Status::permission_denied("write binding mismatch"));
    }
    Ok(ctx)
}

fn unconditional(change: Option<&Change>) -> Result<(), Status> {
    if change.is_some_and(|c| c.expected_revision.is_some()) {
        return Err(Status::failed_precondition(
            "backend does not support conditional updates",
        ));
    }
    Ok(())
}

pub struct CacheAdapter {
    installation: String,
    binding: CacheBinding,
}

impl CacheAdapter {
    pub fn new(
        backend: Arc<dyn Cache>,
        deployment: &str,
        plugin: &str,
        installation: &str,
    ) -> anyhow::Result<Self> {
        ensure!(
            wire::id::parse(installation).is_some(),
            "invalid cache installation"
        );
        Ok(Self {
            installation: installation.into(),
            binding: CacheBinding::new(backend, deployment, plugin, installation)?,
        })
    }

    fn scoped(&self, ctx: &InvocationContext) -> Result<Arc<dyn Cache>, Status> {
        let denied = || Status::permission_denied("unsupported cache scope");
        match ctx.scope.as_ref().and_then(|s| s.target.as_ref()) {
            Some(Target::Installation(_)) => Ok(self.binding.installation()),
            Some(Target::ProjectId(id)) => self
                .binding
                .project(wire::id::parse(id).ok_or_else(denied)?)
                .map_err(|_| denied()),
            _ => Err(denied()),
        }
    }
}

fn cache_status(err: Error) -> Status {
    match err {
        Error::InvalidKey | Error::InvalidTtl | Error::InvalidValue => {
            Status::invalid_argument(err.code())
        }
        Error::ValueTooLarge | Error::Overloaded => Status::resource_exhausted(err.code()),
        Error::Integrity => Status::data_loss(err.code()),
        Error::Timeout => Status::deadline_exceeded(err.code()),
        Error::Unavailable => Status::unavailable(err.code()),
    }
}

#[tonic::async_trait]
impl cache_server::Cache for CacheAdapter {
    async fn get(&self, req: Request<Read>) -> Result<Response<Entry>, Status> {
        let input = req.get_ref();
        let ctx = authorize(&req, &self.installation, "cache.get", input.call.as_ref())?;
        let limit = input.max_bytes as usize;
        cache::validate_read(&input.key, limit).map_err(cache_status)?;
        let value = self
            .scoped(ctx)?
            .get(&input.key, limit)
            .await
            .map_err(cache_status)?;
        if value.as_ref().is_some_and(|bytes| bytes.len() > limit) {
            return Err(cache_status(Error::ValueTooLarge));
        }
        Ok(Response::new(Entry { value }))
    }
    async fn put(&self, req: Request<Write>) -> Result<Response<Applied>, Status> {
        let change = req.get_ref().change.as_ref();
        let ctx = authorize_change(&req, &self.installation, "cache.put", change)?;
        unconditional(change)?;
        let cache = self.scoped(ctx)?;
        let input = req.into_inner();
        let ttl = Duration::from_millis(input.ttl_ms);
        cache::validate_write(&input.key, input.value.len(), ttl).map_err(cache_status)?;
        cache
            .put(&input.key, input.value, ttl)
            .await
            .map_err(cache_status)?;
        Ok(Response::new(Applied {}))
    }
    async fn evict(&self, req: Request<Eviction>) -> Result<Response<Applied>, Status> {
        let input = req.get_ref();
        let ctx = authorize_change(
            &req,
            &self.installation,
            "cache.evict",
            input.change.as_ref(),
        )?;
        unconditional(input.change.as_ref())?;
        self.scoped(ctx)?
            .delete(&input.key)
            .await
            .map_err(cache_status)?;
        Ok(Response::new(Applied {}))
    }
}

/// One pre-authorized publisher, scope and topic. Do not mount a transient
/// publisher on this endpoint. The receiver deduplicates by message ID.
pub struct QueueAdapter {
    installation: String,
    scope: Scope,
    topic: String,
    publisher: Mutex<Box<dyn Queue>>,
}

impl QueueAdapter {
    pub fn new(
        publisher: Box<dyn Queue>,
        installation: &str,
        scope: Scope,
        topic: &str,
    ) -> anyhow::Result<Self> {
        ensure!(
            wire::id::parse(installation).is_some()
                && scope.target.is_some()
                && (1..=128).contains(&topic.len())
                && !topic.chars().any(char::is_control),
            "invalid queue binding"
        );
        Ok(Self {
            installation: installation.into(),
            scope,
            topic: topic.into(),
            publisher: Mutex::new(publisher),
        })
    }
}
#[tonic::async_trait]
impl Publisher for QueueAdapter {
    async fn publish(
        &self,
        req: Request<PublishRequest>,
    ) -> Result<Response<Confirmation>, Status> {
        let input = req.get_ref();
        let ctx = authorize_change(
            &req,
            &self.installation,
            "queue.publish",
            input.change.as_ref(),
        )?;
        unconditional(input.change.as_ref())?;
        let msg = input
            .message
            .as_ref()
            .ok_or_else(|| Status::invalid_argument("missing queue message"))?;
        validate_message(msg).map_err(|_| Status::invalid_argument("invalid queue message"))?;
        if ctx.scope.as_ref() != Some(&self.scope)
            || msg.topic != self.topic
            || msg.message_id != ctx.operation_id
        {
            return Err(Status::permission_denied("queue binding mismatch"));
        }
        let mut publisher = self.publisher.lock().await;
        // A busy publisher can outlive the authenticated decision.
        auth::verify(ctx, &self.installation, "queue.publish", &self.scope, true)
            .map_err(|_| Status::permission_denied("queue authorization expired"))?;
        publisher
            .publish(msg)
            .await
            .map_err(|_| Status::unavailable("queue confirmation unavailable"))?;
        Ok(Response::new(Confirmation {
            message_id: msg.message_id.clone(),
        }))
    }
}
