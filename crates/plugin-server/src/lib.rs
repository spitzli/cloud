//! Shared private runtime for plugins with Tonic services and Axum HTTP probes.

pub mod cache;
pub mod secrets;

use anyhow::ensure;
use axum::{
    http::{Request as HttpRequest, Response as HttpResponse},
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
struct Credential(String);

impl Interceptor for Credential {
    fn call(&mut self, mut request: Request<()>) -> Result<Request<()>, Status> {
        let authorized = request
            .metadata()
            .get("authorization")
            .is_some_and(|value| bool::from(self.0.as_bytes().ct_eq(value.as_bytes())));
        if !authorized {
            return Err(Status::unauthenticated("invalid plugin credential"));
        }
        // Only the transport needs the bearer credential.
        request.metadata_mut().remove("authorization");
        Ok(request)
    }
}

/// A plugin owns its listener and explicitly registers its gRPC services.
pub struct PluginServer {
    listener: TcpListener,
    routes: Routes,
    credential: Credential,
    services: usize,
}

impl PluginServer {
    pub async fn bind(address: SocketAddr, token: &str) -> anyhow::Result<Self> {
        ensure!(
            address.ip().is_loopback(),
            "bind the plugin to a private loopback IP"
        );
        ensure!(
            (32..=512).contains(&token.len()) && token.bytes().all(|byte| byte.is_ascii_graphic()),
            "invalid plugin credential"
        );
        Ok(Self {
            listener: TcpListener::bind(address).await?,
            routes: Routes::default(),
            credential: Credential(format!("Bearer {token}")),
            services: 0,
        })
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

    pub async fn serve(self, shutdown: impl Future<Output = ()>) -> anyhow::Result<()> {
        ensure!(
            self.services > 0,
            "register at least one plugin gRPC service"
        );
        let routes = self
            .routes
            .into_axum_router()
            .route("/healthz", get(|| async { "ok" }))
            .route("/readyz", get(|| async { "ok" }));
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
