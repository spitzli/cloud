//! Native HTTP lifecycle; no framework queue, migration or account bootstrap hooks.
use axum::Router;
use hyper::server::conn::http1;
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    server::graceful::GracefulShutdown,
    service::TowerToHyperService,
};
use std::{future::Future, io, sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::Semaphore};

const MAX_HTTP_CONNECTIONS: usize = 4096;
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_HEADERS: usize = 100;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Message(String),
    #[error("Native HTTP runtime I/O failed")]
    Io(#[from] io::Error),
}
pub type Result<T> = std::result::Result<T, Error>;

/// Existing requests drain, but an open SSE client cannot prevent process shutdown forever.
pub async fn serve_with_shutdown(
    listener: TcpListener,
    app: Router,
    shutdown: impl Future<Output = ()> + Send + 'static,
    grace: Duration,
) -> io::Result<()> {
    if grace.is_zero() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Shutdown grace must be bounded and positive",
        ));
    }
    let mut http1_builder = http1::Builder::new();
    http1_builder
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_READ_TIMEOUT)
        .max_headers(MAX_HEADERS);
    let graceful = GracefulShutdown::new();
    let permits = Arc::new(Semaphore::new(MAX_HTTP_CONNECTIONS));
    tokio::pin!(shutdown);

    loop {
        let stream = tokio::select! {
            () = &mut shutdown => break,
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => stream,
                Err(error) => {
                    if !matches!(
                        error.kind(),
                        io::ErrorKind::ConnectionAborted
                            | io::ErrorKind::ConnectionRefused
                            | io::ErrorKind::ConnectionReset
                    ) {
                        tracing::warn!(%error, "HTTP accept error");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    continue;
                }
            }
        };
        let Ok(permit) = Arc::clone(&permits).try_acquire_owned() else {
            tracing::warn!(
                limit = MAX_HTTP_CONNECTIONS,
                "HTTP connection limit reached, dropping connection"
            );
            continue;
        };
        let _ = stream.set_nodelay(true);
        let service = TowerToHyperService::new(app.clone());
        let io = TokioIo::new(stream);
        let conn = graceful.watch(http1_builder.serve_connection(io, service).with_upgrades());
        tokio::spawn(async move {
            let _permit = permit;
            if let Err(error) = conn.await {
                tracing::debug!(%error, "HTTP connection closed with error");
            }
        });
    }

    drop(listener);
    tokio::time::timeout(grace, graceful.shutdown())
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "HTTP shutdown grace expired"))
}

#[cfg(unix)]
pub fn shutdown_signal() -> io::Result<impl Future<Output = ()> + Send + 'static> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    Ok(async move {
        tokio::select! { _ = terminate.recv() => {}, _ = interrupt.recv() => {} }
    })
}

#[cfg(not(unix))]
pub fn shutdown_signal() -> io::Result<impl Future<Output = ()> + Send + 'static> {
    Ok(async {
        if tokio::signal::ctrl_c().await.is_err() {
            tracing::error!("Shutdown signal listener failed");
        }
    })
}
