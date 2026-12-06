use std::pin::Pin;

use futures_util::{Stream, StreamExt};
use prost::Message;
use tonic::{Code, Request, Response, Status};
use wire::cloud::{self as w, apps_server::Apps, operations_server::Operations};

use crate::{
    application::api::Api,
    domain::Error,
    identity::{Actor, Identity},
};

#[derive(Clone)]
pub struct Grpc {
    pub api: Api,
    pub identity: Identity,
}

impl Grpc {
    async fn actor<T>(&self, request: &Request<T>) -> Result<Actor, Error> {
        let header = request
            .metadata()
            .get("authorization")
            .and_then(|value| value.to_str().ok());
        self.identity.bearer(header, false).await
    }
}

fn key<T>(request: &Request<T>) -> Option<String> {
    request
        .metadata()
        .get("idempotency-key")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

pub fn status(error: Error) -> Status {
    use w::FailureCode::*;
    let code = match error.code {
        Unauthenticated => Code::Unauthenticated,
        Forbidden => Code::PermissionDenied,
        InvalidInput | CursorInvalid => Code::InvalidArgument,
        NotFound => Code::NotFound,
        QuotaExhausted => Code::ResourceExhausted,
        IdempotencyConflict => Code::AlreadyExists,
        StaleGeneration | Busy | ProviderFailed | OutcomeUnknown => Code::FailedPrecondition,
        Unavailable | OfferingUnavailable | Unspecified => Code::Unavailable,
    };
    Status::with_details(code, error.to_string(), error.wire().encode_to_vec().into())
}

#[tonic::async_trait]
impl Apps for Grpc {
    async fn create_app(
        &self,
        request: Request<w::CreateAppRequest>,
    ) -> Result<Response<w::OperationReceipt>, Status> {
        let actor = self.actor(&request).await.map_err(status)?;
        let key = key(&request);
        self.api
            .create(&actor, key.as_deref(), request.into_inner())
            .await
            .map(Response::new)
            .map_err(status)
    }

    async fn update_app(
        &self,
        request: Request<w::UpdateAppRequest>,
    ) -> Result<Response<w::OperationReceipt>, Status> {
        let actor = self.actor(&request).await.map_err(status)?;
        let key = key(&request);
        self.api
            .update(&actor, key.as_deref(), request.into_inner())
            .await
            .map(Response::new)
            .map_err(status)
    }

    async fn delete_app(
        &self,
        request: Request<w::DeleteAppRequest>,
    ) -> Result<Response<w::OperationReceipt>, Status> {
        let actor = self.actor(&request).await.map_err(status)?;
        let key = key(&request);
        self.api
            .delete(&actor, key.as_deref(), request.into_inner())
            .await
            .map(Response::new)
            .map_err(status)
    }

    async fn get_app(
        &self,
        request: Request<w::GetAppRequest>,
    ) -> Result<Response<w::App>, Status> {
        let actor = self.actor(&request).await.map_err(status)?;
        self.api
            .get(&actor, request.into_inner())
            .await
            .map(Response::new)
            .map_err(status)
    }
}

#[tonic::async_trait]
impl Operations for Grpc {
    async fn get_operation(
        &self,
        request: Request<w::GetOperationRequest>,
    ) -> Result<Response<w::Operation>, Status> {
        let actor = self.actor(&request).await.map_err(status)?;
        self.api
            .operation(&actor, request.into_inner())
            .await
            .map(Response::new)
            .map_err(status)
    }

    async fn list_events(
        &self,
        request: Request<w::ListEventsRequest>,
    ) -> Result<Response<w::EventPage>, Status> {
        let actor = self.actor(&request).await.map_err(status)?;
        self.api
            .events(&actor, request.into_inner())
            .await
            .map(Response::new)
            .map_err(status)
    }

    type WatchEventsStream = Pin<Box<dyn Stream<Item = Result<w::OperationEvent, Status>> + Send>>;

    async fn watch_events(
        &self,
        request: Request<w::ListEventsRequest>,
    ) -> Result<Response<Self::WatchEventsStream>, Status> {
        let actor = self.actor(&request).await.map_err(status)?;
        let stream = self
            .api
            .watch(actor, request.into_inner())
            .map(|result| result.map_err(status));
        Ok(Response::new(Box::pin(stream)))
    }
}
