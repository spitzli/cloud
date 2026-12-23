//! Shared private runtime for plugins with Tonic services and Axum HTTP probes.

pub mod auth;
pub mod cache;
pub mod secrets;

use anyhow::ensure;
use axum::{
    Router,
    extract::{Request as AxumRequest, State},
    http::{Request as HttpRequest, Response as HttpResponse, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use std::{convert::Infallible, future::Future, net::SocketAddr, time::Duration};
use subtle::ConstantTimeEq as _;
use tokio::net::TcpListener;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::{
    Request, Status,
    server::NamedService,
    service::{Interceptor, Routes, interceptor::InterceptedService},
    transport::Server,
};

const DRAIN_LIMIT: Duration = Duration::from_secs(8);

#[derive(Clone)]
pub(crate) struct Credential(String);

impl Interceptor for Credential {
    fn call(&mut self, mut request: Request<()>) -> Result<Request<()>, Status> {
        let values = request.metadata().get_all("authorization");
        let mut values = values.iter();
        let authorized = values
            .next()
            .is_some_and(|value| self.accepts(value.as_bytes()))
            && values.next().is_none();
        if !authorized {
            return Err(Status::unauthenticated("invalid plugin credential"));
        }
        // Only the transport needs the bearer credential.
        request.metadata_mut().remove("authorization");
        Ok(request)
    }
}

impl Credential {
    fn new(token: &str) -> anyhow::Result<Self> {
        ensure!(
            (32..=512).contains(&token.len()) && token.bytes().all(|byte| byte.is_ascii_graphic()),
            "invalid plugin credential"
        );
        Ok(Self(format!("Bearer {token}")))
    }

    fn accepts(&self, value: &[u8]) -> bool {
        bool::from(self.0.as_bytes().ct_eq(value))
    }
}

async fn operator_auth(
    State(credential): State<Credential>,
    mut request: AxumRequest,
    next: Next,
) -> Response {
    let values = request.headers().get_all(header::AUTHORIZATION);
    let mut values = values.iter();
    if !values
        .next()
        .is_some_and(|value| credential.accepts(value.as_bytes()))
        || values.next().is_some()
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    request.headers_mut().remove(header::AUTHORIZATION);
    next.run(request).await
}

/// A plugin owns its listener and explicitly registers its gRPC services.
pub struct PluginServer {
    listener: TcpListener,
    routes: Routes,
    credential: Credential,
    operator: Option<Router>,
    gateway: Option<Credential>,
    operator_credential: Option<Credential>,
    services: usize,
}

impl PluginServer {
    pub async fn bind(address: SocketAddr, token: &str) -> anyhow::Result<Self> {
        ensure!(
            address.ip().is_loopback(),
            "bind the plugin to a private loopback IP"
        );
        let credential = Credential::new(token)?;
        Ok(Self {
            listener: TcpListener::bind(address).await?,
            routes: Routes::default(),
            credential,
            operator: None,
            gateway: None,
            operator_credential: None,
            services: 0,
        })
    }

    /// The loopback listener may use an OS-assigned ephemeral port.
    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    /// Mount provider-owned operator routes below /v1/operator.
    /// The operator gateway must enforce staff action authorization before forwarding.
    pub fn with_operator_routes(mut self, token: &str, routes: Router) -> anyhow::Result<Self> {
        ensure!(
            self.operator.is_none(),
            "operator routes are already configured"
        );
        let credential = Credential::new(token)?;
        ensure!(
            !self.credential.accepts(credential.0.as_bytes()),
            "operator and RPC credentials must differ"
        );
        ensure!(
            !self
                .gateway
                .as_ref()
                .is_some_and(|gateway| gateway.accepts(credential.0.as_bytes())),
            "gateway and operator credentials must differ"
        );
        self.operator_credential = Some(credential.clone());
        let routes = routes.layer(middleware::from_fn_with_state(credential, operator_auth));
        self.operator = Some(Router::new().nest("/v1/operator", routes));
        Ok(self)
    }

    pub fn add_service<S, B>(mut self, service: S) -> Self
    where
        S: tonic::codegen::Service<
                HttpRequest<tonic::body::Body>,
                Response = HttpResponse<B>,
                Error = Infallible,
            > + NamedService
            + Clone
            + Send
            + Sync
            + 'static,
        S::Future: Send + 'static,
        B: axum::body::HttpBody<Data = axum::body::Bytes> + Send + 'static,
        B::Error: Into<axum::BoxError>,
    {
        self.routes = self
            .routes
            .add_service(InterceptedService::new(service, self.credential.clone()));
        self.services += 1;
        self
    }

    /// Mount a delegated gRPC service on its own gateway-only credential.
    /// The interceptor authenticates the peer. The handler must call
    /// auth::require with its own action, target and write classification.
    pub fn add_gateway_service<S, B>(mut self, token: &str, service: S) -> anyhow::Result<Self>
    where
        S: tonic::codegen::Service<
                HttpRequest<tonic::body::Body>,
                Response = HttpResponse<B>,
                Error = Infallible,
            > + NamedService
            + Clone
            + Send
            + Sync
            + 'static,
        S::Future: Send + 'static,
        B: axum::body::HttpBody<Data = axum::body::Bytes> + Send + 'static,
        B::Error: Into<axum::BoxError>,
    {
        let credential = Credential::new(token)?;
        ensure!(
            !self.credential.accepts(credential.0.as_bytes())
                && !self
                    .operator_credential
                    .as_ref()
                    .is_some_and(|operator| operator.accepts(credential.0.as_bytes())),
            "use a dedicated gateway credential"
        );
        ensure!(
            self.gateway
                .as_ref()
                .is_none_or(|gateway| gateway.accepts(credential.0.as_bytes())),
            "gateway services on a listener must use the same credential"
        );
        self.gateway = Some(credential.clone());
        self.routes = self
            .routes
            .add_service(InterceptedService::new(service, auth::Gateway(credential)));
        self.services += 1;
        Ok(self)
    }

    pub async fn serve(self, shutdown: impl Future<Output = ()>) -> anyhow::Result<()> {
        ensure!(
            self.services > 0,
            "register at least one plugin gRPC service"
        );
        let mut routes = self
            .routes
            .into_axum_router()
            .route("/healthz", get(|| async { "ok" }))
            .route("/readyz", get(|| async { "ok" }));
        if let Some(operator) = self.operator {
            routes = routes.merge(operator);
        }
        tracing::info!(address = %self.listener.local_addr()?, services = self.services, "plugin listener ready");
        let (stop, drain) = tokio::sync::oneshot::channel();
        let server = Server::builder()
            .accept_http1(true)
            .timeout(Duration::from_secs(5))
            .concurrency_limit_per_connection(32)
            .add_routes(Routes::from(routes))
            .serve_with_incoming_shutdown(TcpListenerStream::new(self.listener), async {
                let _ = drain.await;
            });
        tokio::pin!(server);
        tokio::select! {
            result = &mut server => result?,
            () = shutdown => {
                let _ = stop.send(());
                match tokio::time::timeout(DRAIN_LIMIT, server).await {
                    Ok(result) => result?,
                    Err(_) => tracing::warn!("plugin listener exceeded its drain deadline"),
                }
            }
        }
        Ok(())
    }
}

pub async fn shutdown_signal() -> std::io::Result<()> {
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        result = tokio::signal::ctrl_c() => result,
        _ = term.recv() => Ok(()),
    }
}
