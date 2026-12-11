use std::{sync::Arc, time::Duration};

use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    extract::{Request, State},
    http::Method,
    response::Response,
    routing::any,
};
use connectrpc::{
    Dispatcher as RpcDispatcher, EncodedBody, EncodedResponse, Payload, Protocol, RequestContext,
    codec::CodecFormat,
    dispatcher::{
        MethodDescriptor, RequestStream, StreamingResult, UnaryResult, unimplemented_streaming,
        unimplemented_unary,
    },
};
use prost::Message as _;
use prost_reflect::DynamicMessage;
use tracing::Instrument as _;
use wire::cloud::FailureCode;

use crate::{
    domain::{Error, Result},
    identity::{Actor, Identity},
    transport::{connect, rpc},
};

use super::{
    Dispatcher, Ingress, Invocation, MAX_MESSAGE_BYTES, pinned_release, project_from_message,
};

impl Dispatcher {
    pub fn rpc_router(self: Arc<Self>, identity: Identity) -> Router {
        Router::new()
            .route(self.rpc.as_str(), any(handle))
            .with_state(Ingress {
                identity,
                dispatcher: self,
            })
    }
}

async fn handle(State(ingress): State<Ingress>, request: Request) -> Response {
    let actor = ingress.identity.header(request.headers(), false).await;
    if ingress.dispatcher.conceals_from(actor.as_ref().ok()).await {
        return rpc::unknown_procedure(request).await;
    }
    let invocation = match Invocation::new() {
        Ok(invocation) => Arc::new(invocation),
        Err(error) => return rpc::failure(request, connect::status(error)).await,
    };
    let protocol = Protocol::detect(request.headers()).map(|value| value.protocol);
    let transport = match protocol {
        Some(Protocol::Grpc) => "grpc",
        Some(Protocol::GrpcWeb) => "grpc-web",
        _ => "connect",
    };
    let actor = actor.and_then(|actor| match request.uri().query() {
        Some(_) => Err(Error::invalid("query")),
        None => Ok(actor),
    });
    let actor = match actor {
        Ok(actor) => actor,
        Err(error) => {
            return reject(&ingress.dispatcher, &invocation, request, transport, error).await;
        }
    };
    // Preserve the established native gRPC unary frame validation and audit.
    let request = if protocol == Some(Protocol::Grpc) && request.method() == Method::POST {
        let (parts, body) = request.into_parts();
        match native_unary(body).await {
            Ok(body) => Request::from_parts(parts, Body::from(body)),
            Err(error) => {
                let request = Request::from_parts(parts, Body::empty());
                return reject(&ingress.dispatcher, &invocation, request, transport, error).await;
            }
        }
    } else {
        request
    };

    let release = match pinned_release(request.headers()) {
        Ok(release) => release.map(str::to_owned),
        Err(error) => {
            return reject(&ingress.dispatcher, &invocation, request, transport, error).await;
        }
    };
    let registry = ExtensionRpc {
        dispatcher: ingress.dispatcher,
        actor,
        invocation: invocation.clone(),
        transport,
        release,
    };
    let mut response = rpc::render(registry, request).await;
    invocation.attach(response.headers_mut());
    response
}

async fn native_unary(body: Body) -> Result<Bytes> {
    let bytes = tokio::time::timeout(
        Duration::from_secs(8),
        to_bytes(body, MAX_MESSAGE_BYTES + 5),
    )
    .await
    .map_err(|_| FailureCode::Unavailable)?
    .map_err(|_| Error::invalid("input"))?;
    let [0, a, b, c, d, rest @ ..] = bytes.as_ref() else {
        return Err(Error::invalid("input"));
    };
    if u32::from_be_bytes([*a, *b, *c, *d]) as usize != rest.len() {
        return Err(Error::invalid("input"));
    }
    Ok(bytes)
}

async fn reject(
    dispatcher: &Dispatcher,
    invocation: &Invocation,
    request: Request,
    transport: &'static str,
    error: Error,
) -> Response {
    invocation.log(dispatcher, transport, error.code.as_str_name());
    let mut error = connect::status(error);
    invocation.attach(error.trailers_mut());
    let mut response = rpc::failure(request, error).await;
    invocation.attach(response.headers_mut());
    response
}

struct ExtensionRpc {
    dispatcher: Arc<Dispatcher>,
    actor: Actor,
    invocation: Arc<Invocation>,
    transport: &'static str,
    release: Option<String>,
}

impl RpcDispatcher for ExtensionRpc {
    fn lookup(&self, path: &str) -> Option<MethodDescriptor> {
        (self.dispatcher.rpc.as_str().trim_start_matches('/') == path)
            .then(|| MethodDescriptor::unary(false))
    }

    fn call_unary(
        &self,
        _: &str,
        _: RequestContext,
        request: Payload,
        format: CodecFormat,
    ) -> UnaryResult {
        let dispatcher = self.dispatcher.clone();
        let actor = self.actor.clone();
        let invocation = self.invocation.clone();
        let transport = self.transport;
        let release = self.release.clone();
        Box::pin(async move {
            let result = async {
                let request = request.encoded().map_err(|_| Error::invalid("input"))?;
                invoke(
                    &dispatcher,
                    &actor,
                    &invocation,
                    &request,
                    format,
                    release.as_deref(),
                )
                .await
            }
            .instrument(invocation.span.clone())
            .await;
            let outcome = result
                .as_ref()
                .map_or_else(|error| error.code.as_str_name(), |_| "ok");
            invocation.log(&dispatcher, transport, outcome);
            result
                .map(|output| EncodedResponse::new(EncodedBody::from(Bytes::from(output))))
                .map_err(|error| {
                    let mut status = connect::status(error);
                    invocation.attach(status.trailers_mut());
                    status
                })
        })
    }

    fn call_server_streaming(
        &self,
        path: &str,
        _: RequestContext,
        _: Bytes,
        _: CodecFormat,
    ) -> StreamingResult {
        unimplemented_streaming(path)
    }

    fn call_client_streaming(
        &self,
        path: &str,
        _: RequestContext,
        _: RequestStream,
        _: CodecFormat,
    ) -> UnaryResult {
        unimplemented_unary(path)
    }

    fn call_bidi_streaming(
        &self,
        path: &str,
        _: RequestContext,
        _: RequestStream,
        _: CodecFormat,
    ) -> StreamingResult {
        unimplemented_streaming(path)
    }
}

async fn invoke(
    dispatcher: &Dispatcher,
    actor: &Actor,
    invocation: &Invocation,
    request: &[u8],
    format: CodecFormat,
    release: Option<&str>,
) -> Result<Vec<u8>> {
    let descriptor = dispatcher.extension.contract.method.input();
    let input = match format {
        CodecFormat::Proto => {
            DynamicMessage::decode(descriptor, request).map_err(|_| Error::invalid("input"))?
        }
        CodecFormat::Json => {
            let json: serde_json::Value =
                serde_json::from_slice(request).map_err(|_| Error::invalid("input"))?;
            DynamicMessage::deserialize(descriptor, json).map_err(|_| Error::invalid("input"))?
        }
        _ => return Err(Error::invalid("contentType")),
    };
    let project = project_from_message(input)?;
    let output = dispatcher
        .invoke(actor, project, &invocation.request_id, release)
        .await?;
    let bytes = match format {
        CodecFormat::Proto => output.encode_to_vec(),
        CodecFormat::Json => serde_json::to_vec(&output).map_err(|_| FailureCode::Unavailable)?,
        _ => return Err(Error::invalid("contentType")),
    };
    if bytes.len() > MAX_MESSAGE_BYTES {
        return Err(FailureCode::Unavailable.into());
    }
    Ok(bytes)
}
