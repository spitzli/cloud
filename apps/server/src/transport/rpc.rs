use std::{
    sync::Arc,
    task::{Context, Poll},
};

use axum::{
    body::{Body, Bytes},
    extract::{Request, State},
    http::{Method, StatusCode, Uri, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use connectrpc::{
    ConnectError, Dispatcher, Payload, Protocol, RequestContext, Router,
    codec::CodecFormat,
    dispatcher::{
        MethodDescriptor, RequestStream, StreamingResult, UnaryResult, unimplemented_streaming,
        unimplemented_unary,
    },
};
use http_body::{Body as HttpBody, Frame, SizeHint};
use std::pin::Pin;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tower::ServiceExt as _;

/// Normalize both concealed extensions and genuinely unknown procedures
/// before Connect renders its protocol-specific method-not-found response.
pub async fn unknown_procedure(mut request: Request) -> Response {
    let Some(protocol) = Protocol::detect(request.headers()) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if protocol.protocol == Protocol::Connect
        && !request
            .uri()
            .path()
            .trim_start_matches('/')
            .split_once('/')
            .is_some_and(|(service, method)| {
                service.contains('.') && !method.is_empty() && !method.contains('/')
            })
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    *request.uri_mut() = Uri::from_static("/unregistered/Unknown");
    render(Router::new(), request).await
}

pub(crate) async fn render<D: Dispatcher>(dispatcher: D, request: Request) -> Response {
    match super::connect::service(dispatcher).oneshot(request).await {
        Ok(response) => response.map(Body::new),
        Err(never) => match never {},
    }
}

/// Render a result rejected before decoding through Connect's native codec.
/// The minimal request carries neither the untrusted body nor its deadlines.
pub(crate) async fn failure(request: Request, error: ConnectError) -> Response {
    let protocol = Protocol::detect(request.headers()).map(|value| value.protocol);
    let (content_type, body) = match protocol {
        Some(Protocol::Grpc) => ("application/grpc+proto", Body::from([0_u8; 5].to_vec())),
        Some(Protocol::GrpcWeb) => ("application/grpc-web+proto", Body::from([0_u8; 5].to_vec())),
        _ => ("application/json", Body::from("{}")),
    };
    let request = Request::builder()
        .uri("/rejected/Request")
        .method(Method::POST)
        .version(request.version())
        .header(header::CONTENT_TYPE, content_type)
        .body(body)
        .expect("static Connect error request");
    render(Rejected(error), request).await
}

struct Rejected(ConnectError);

impl Dispatcher for Rejected {
    fn lookup(&self, path: &str) -> Option<MethodDescriptor> {
        (path == "rejected/Request").then(|| MethodDescriptor::unary(false))
    }

    fn call_unary(&self, _: &str, _: RequestContext, _: Payload, _: CodecFormat) -> UnaryResult {
        let error = self.0.clone();
        Box::pin(async move { Err(error) })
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

#[derive(Clone)]
pub struct Admission {
    pub slots: Arc<Semaphore>,
    pub grpc_enabled: bool,
}

pub async fn admit(State(admission): State<Admission>, request: Request, next: Next) -> Response {
    let protocol = Protocol::detect(request.headers()).map(|value| value.protocol);
    if !admission.grpc_enabled && matches!(protocol, Some(Protocol::Grpc | Protocol::GrpcWeb)) {
        return unknown_procedure(request).await;
    }
    let Ok(permit) = admission.slots.try_acquire_owned() else {
        return failure(
            request,
            ConnectError::resource_exhausted("RPC capacity exhausted"),
        )
        .await;
    };
    let mut response = next.run(request).await;
    if protocol == Some(Protocol::Grpc) {
        // Connect includes grpc-status in initial headers and in the final
        // trailers on early errors. Tonic clients stop at an initial status,
        // which prevents them reading the structured details in the trailers.
        response.headers_mut().remove("grpc-status");
        response.headers_mut().remove("grpc-message");
    }
    response.map(|body| {
        Body::new(AdmittedBody {
            body,
            _permit: permit,
        })
    })
}

struct AdmittedBody {
    body: Body,
    _permit: OwnedSemaphorePermit,
}

impl HttpBody for AdmittedBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        Pin::new(&mut self.body).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router as AxumRouter, middleware, routing::post};

    #[tokio::test]
    async fn admission_is_held_until_the_response_body_is_dropped() {
        let routes = AxumRouter::new()
            .route(
                "/example.v1.Service/Watch",
                post(|| async {
                    Body::from_stream(
                        futures_util::stream::pending::<Result<Bytes, std::io::Error>>(),
                    )
                }),
            )
            .layer(middleware::from_fn_with_state(
                Admission {
                    slots: Arc::new(Semaphore::new(1)),
                    grpc_enabled: true,
                },
                admit,
            ));
        let request = || {
            Request::builder()
                .method(Method::POST)
                .uri("/example.v1.Service/Watch")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .unwrap()
        };
        let held = routes.clone().oneshot(request()).await.unwrap();
        assert_eq!(held.status(), StatusCode::OK);
        let busy = routes.clone().oneshot(request()).await.unwrap();
        assert_eq!(busy.status(), StatusCode::TOO_MANY_REQUESTS);
        drop(held);
        assert_eq!(
            routes.oneshot(request()).await.unwrap().status(),
            StatusCode::OK
        );
    }
}
