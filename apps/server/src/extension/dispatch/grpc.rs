use std::{sync::Arc, time::Duration};

use crate::{domain::Error, identity::Identity, transport::grpc::status as grpc_status};
use axum::{
    body::{Body, to_bytes},
    extract::{Request as HttpRequest, State},
    http::header,
    routing::post,
};
use prost::Message;
use prost_reflect::DynamicMessage;
use tonic::{Request, Status, service::Routes};
use tracing::Instrument;
use wire::cloud::{Failure, FailureCode};

use super::{
    Dispatcher, DynamicCodec, Ingress, Invocation, MAX_MESSAGE_BYTES, project_from_message,
};

const GRPC_FRAME_HEADER_BYTES: usize = 5;

impl Dispatcher {
    pub fn grpc_routes(self: Arc<Self>, identity: Identity, routes: Routes) -> Routes {
        let route = self.rpc.as_str().to_owned();
        routes
            .into_axum_router()
            .route(
                &route,
                post(grpc).with_state(Ingress {
                    identity,
                    dispatcher: self,
                }),
            )
            .into()
    }
}

async fn grpc(
    State(ingress): State<Ingress>,
    request: HttpRequest,
) -> axum::http::Response<tonic::body::Body> {
    let actor = ingress.identity.header(request.headers(), false).await;
    if ingress.dispatcher.conceals_from(actor.as_ref().ok()).await {
        return Status::unimplemented("").into_http();
    }
    let invocation = match Invocation::new() {
        Ok(invocation) => invocation,
        Err(error) => return grpc_status(error).into_http(),
    };
    let result = async {
        let actor = actor?;
        let (parts, body) = request.into_parts();
        let content_type = parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next());
        if !matches!(
            content_type,
            Some("application/grpc" | "application/grpc+proto")
        ) {
            return Err(Error::invalid("contentType"));
        }
        if parts.uri.query().is_some() {
            return Err(Error::invalid("query"));
        }
        let body = tokio::time::timeout(
            Duration::from_secs(8),
            to_bytes(body, MAX_MESSAGE_BYTES + GRPC_FRAME_HEADER_BYTES),
        )
        .await
        .map_err(|_| FailureCode::Unavailable)?
        .map_err(|_| Error::invalid("input"))?;
        // Bound the entire unary body and reject additional frames before Tonic decodes it.
        let [0, a, b, c, d, rest @ ..] = body.as_ref() else {
            return Err(Error::invalid("input"));
        };
        if u32::from_be_bytes([*a, *b, *c, *d]) as usize != rest.len() {
            return Err(Error::invalid("input"));
        }
        let request_id = &invocation.request_id;
        let dispatcher = &ingress.dispatcher;
        let actor = &actor;
        let service = tower::service_fn(move |request: Request<DynamicMessage>| async move {
            let project = project_from_message(request.into_inner()).map_err(grpc_status)?;
            dispatcher
                .invoke(actor, project, request_id)
                .await
                .map(tonic::Response::new)
                .map_err(grpc_status)
        });
        let codec = DynamicCodec {
            descriptor: dispatcher.extension.contract.method.input(),
            invalid_message: || grpc_status(Error::invalid("input")),
        };
        Ok(tonic::server::Grpc::new(codec)
            .max_decoding_message_size(MAX_MESSAGE_BYTES)
            .max_encoding_message_size(MAX_MESSAGE_BYTES)
            .unary(
                service,
                axum::http::Request::from_parts(parts, Body::from(body)),
            )
            .await)
    }
    .instrument(invocation.span.clone())
    .await;
    let mut response = result.unwrap_or_else(|error| grpc_status(error).into_http());
    let status = Status::from_header_map(response.headers());
    let outcome = status.as_ref().map_or("ok", |status| {
        Failure::decode(status.details())
            .ok()
            .and_then(|failure| FailureCode::try_from(failure.code).ok())
            .filter(|code| *code != FailureCode::Unspecified)
            .map_or("grpc_error", |code| code.as_str_name())
    });
    invocation.log(&ingress.dispatcher, "grpc", outcome);
    invocation.attach(response.headers_mut());
    response
}
