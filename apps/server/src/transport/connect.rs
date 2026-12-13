use std::{sync::Arc, time::Duration};

use axum::Router;
use base64::{Engine as _, engine::general_purpose::STANDARD_NO_PAD};
use connectrpc::{
    ConnectError, ConnectRpcService, DeadlinePolicy, ErrorCode, ErrorDetail, Limits,
    RequestContext, Response, Router as ConnectRouter, ServiceRequest, ServiceResult,
    ServiceStream,
};
use futures_util::StreamExt as _;
use prost::Message as _;
use tokio::sync::{Semaphore, watch};

use crate::{
    application::api::Api,
    domain::Error,
    identity::{Actor, Identity},
};

mod generated {
    connectrpc::include_generated!("connect_cloud.rs");
}

use generated::spitzli::cloud::v1 as rpc;
pub(super) use generated::spitzli::iam::v1 as iam_rpc;

const MAX_RPC_MESSAGE_BYTES: usize = 16_384;
const RPC_TIMEOUT: Duration = Duration::from_secs(30);

pub fn router(api: Api, identity: Identity, stop: watch::Receiver<()>) -> Router {
    let service = Arc::new(PublicRpc {
        api,
        identity,
        stop,
        watches: Arc::new(Semaphore::new(32)),
    });
    let dispatch = rpc::AppsExt::register(service.clone(), ConnectRouter::new());
    mount(rpc::OperationsExt::register(service, dispatch))
}

/// Mount only declared procedures so Axum can still merge HTTP routes and
/// install its common response for unknown procedures.
pub(crate) fn mount(dispatch: ConnectRouter) -> Router {
    let paths: Vec<_> = dispatch.methods().map(|path| format!("/{path}")).collect();
    let service = service(dispatch);
    paths.iter().fold(Router::new(), |router, path| {
        router.route_service(path, service.clone())
    })
}

pub(crate) fn service<D: connectrpc::Dispatcher>(dispatch: D) -> ConnectRpcService<D> {
    ConnectRpcService::new(dispatch)
        .with_limits(
            Limits::default()
                .with_max_message_size(MAX_RPC_MESSAGE_BYTES)
                .with_max_request_body_size(MAX_RPC_MESSAGE_BYTES + 5),
        )
        .with_deadline_policy(
            DeadlinePolicy::new()
                .with_default_timeout(RPC_TIMEOUT)
                .with_max(RPC_TIMEOUT),
        )
}

struct PublicRpc {
    api: Api,
    identity: Identity,
    stop: watch::Receiver<()>,
    watches: Arc<Semaphore>,
}

impl PublicRpc {
    async fn actor(&self, context: &RequestContext) -> Result<Actor, ConnectError> {
        self.identity
            .header(context.headers(), false)
            .await
            .map_err(status)
    }
}

fn key(context: &RequestContext) -> Option<&str> {
    context
        .header("idempotency-key")
        .and_then(|value| value.to_str().ok())
}

pub(crate) fn status(error: Error) -> ConnectError {
    use wire::cloud::FailureCode::*;
    let code = match error.code {
        Unauthenticated => ErrorCode::Unauthenticated,
        Forbidden => ErrorCode::PermissionDenied,
        InvalidInput | CursorInvalid => ErrorCode::InvalidArgument,
        NotFound => ErrorCode::NotFound,
        QuotaExhausted => ErrorCode::ResourceExhausted,
        IdempotencyConflict => ErrorCode::AlreadyExists,
        StaleGeneration | Busy | ProviderFailed | OutcomeUnknown => ErrorCode::FailedPrecondition,
        Unavailable | OfferingUnavailable | Unspecified => ErrorCode::Unavailable,
    };
    status_as(error, code)
}

pub(super) fn status_as(error: Error, code: ErrorCode) -> ConnectError {
    ConnectError::new(code, error.to_string()).with_detail(ErrorDetail {
        type_url: "spitzli.cloud.v1.Failure".into(),
        value: Some(STANDARD_NO_PAD.encode(error.wire().encode_to_vec())),
        debug: None,
    })
}

// Connect reads JSON and binary messages into the same validated wire format.
// The Core continues using the Prost types shared by the other transports.
pub(super) fn input<T: prost::Message + Default>(bytes: &[u8]) -> Result<T, ConnectError> {
    T::decode(bytes).map_err(|_| status(Error::invalid("body")))
}

pub(super) fn output<T: buffa::Message>(value: impl prost::Message) -> Result<T, ConnectError> {
    T::decode_from_slice(&value.encode_to_vec())
        .map_err(|_| ConnectError::internal("invalid Core response"))
}

fn response<T: buffa::Message>(
    value: crate::domain::Result<impl prost::Message>,
) -> ServiceResult<T> {
    Response::ok(output(value.map_err(status)?)?)
}

#[allow(refining_impl_trait)]
impl rpc::Apps for PublicRpc {
    async fn create_app(
        &self,
        context: RequestContext,
        request: ServiceRequest<'_, rpc::CreateAppRequest>,
    ) -> ServiceResult<rpc::OperationReceipt> {
        let actor = self.actor(&context).await?;
        response(
            self.api
                .create(&actor, key(&context), input(request.bytes())?)
                .await,
        )
    }

    async fn get_app(
        &self,
        context: RequestContext,
        request: ServiceRequest<'_, rpc::GetAppRequest>,
    ) -> ServiceResult<rpc::App> {
        let actor = self.actor(&context).await?;
        response(self.api.get(&actor, input(request.bytes())?).await)
    }

    async fn list_apps(
        &self,
        context: RequestContext,
        request: ServiceRequest<'_, rpc::ListAppsRequest>,
    ) -> ServiceResult<rpc::AppPage> {
        let actor = self.actor(&context).await?;
        response(self.api.list(&actor, input(request.bytes())?).await)
    }

    async fn update_app(
        &self,
        context: RequestContext,
        request: ServiceRequest<'_, rpc::UpdateAppRequest>,
    ) -> ServiceResult<rpc::OperationReceipt> {
        let actor = self.actor(&context).await?;
        response(
            self.api
                .update(&actor, key(&context), input(request.bytes())?)
                .await,
        )
    }

    async fn delete_app(
        &self,
        context: RequestContext,
        request: ServiceRequest<'_, rpc::DeleteAppRequest>,
    ) -> ServiceResult<rpc::OperationReceipt> {
        let actor = self.actor(&context).await?;
        response(
            self.api
                .delete(&actor, key(&context), input(request.bytes())?)
                .await,
        )
    }

    async fn queue_app_build(
        &self,
        context: RequestContext,
        request: ServiceRequest<'_, rpc::QueueAppBuildRequest>,
    ) -> ServiceResult<rpc::AppBuild> {
        let actor = self.actor(&context).await?;
        response(
            self.api
                .queue_build(&actor, key(&context), input(request.bytes())?)
                .await,
        )
    }

    async fn get_app_build(
        &self,
        context: RequestContext,
        request: ServiceRequest<'_, rpc::GetAppBuildRequest>,
    ) -> ServiceResult<rpc::AppBuild> {
        let actor = self.actor(&context).await?;
        response(self.api.build(&actor, input(request.bytes())?).await)
    }
}

#[allow(refining_impl_trait)]
impl rpc::Operations for PublicRpc {
    async fn get_operation(
        &self,
        context: RequestContext,
        request: ServiceRequest<'_, rpc::GetOperationRequest>,
    ) -> ServiceResult<rpc::Operation> {
        let actor = self.actor(&context).await?;
        response(self.api.operation(&actor, input(request.bytes())?).await)
    }

    async fn list_events(
        &self,
        context: RequestContext,
        request: ServiceRequest<'_, rpc::ListEventsRequest>,
    ) -> ServiceResult<rpc::EventPage> {
        let actor = self.actor(&context).await?;
        response(self.api.events(&actor, input(request.bytes())?).await)
    }

    async fn watch_events(
        &self,
        context: RequestContext,
        request: ServiceRequest<'_, rpc::ListEventsRequest>,
    ) -> ServiceResult<ServiceStream<rpc::OperationEvent>> {
        let actor = self.actor(&context).await?;
        let permit =
            self.watches.clone().try_acquire_owned().map_err(|_| {
                ConnectError::resource_exhausted("operation watch capacity exhausted")
            })?;
        let events = self.api.watch(actor, input(request.bytes())?);
        let mut stop = self.stop.clone();
        let stream = async_stream::try_stream! {
            let _permit = permit;
            tokio::pin!(events);
            loop {
                let event = tokio::select! {
                    biased;
                    _ = stop.changed() => Err(ConnectError::unavailable("service restart")),
                    event = events.next() => Ok(event),
                }?;
                match event {
                    Some(event) => yield output(event.map_err(status)?)?,
                    None => break,
                }
            }
        };
        Ok(Response::stream(stream))
    }
}
