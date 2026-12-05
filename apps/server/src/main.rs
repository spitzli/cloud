use std::{env, net::SocketAddr, sync::Arc, time::Duration};

use axum::{
    Router,
    extract::{Request, State},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use provider::{Provider, Remote};
use server::{
    api::Api, domain::Error, grpc::Grpc, http, identity::Identity, mcp, socket, store::Store,
    worker,
};
use wire::cloud::{apps_server::AppsServer, operations_server::OperationsServer};

const INSTANCE: &str = "reference-container-v1";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let command = env::args().nth(1);
    let dsn = env::var("CLOUD_DSN")?;
    if command.as_deref() == Some("bootstrap") {
        let input: Vec<_> = env::args().skip(2).collect();
        let [subject, quota] = input.as_slice() else {
            anyhow::bail!("usage: server bootstrap SUBJECT QUOTA");
        };
        let project = Store::open(&dsn, None)
            .await?
            .bootstrap_project(&env::var("CLOUD_ISSUER")?, subject, quota.parse()?)
            .await?;
        println!("{project}");
        return Ok(());
    }

    let identity = match env::var("CLOUD_ISSUER") {
        Ok(issuer) => Some(Identity::new(
            issuer,
            env::var("CLOUD_API_AUDIENCE")?,
            env::var("CLOUD_MCP_AUDIENCE")?,
        )?),
        Err(env::VarError::NotPresent) => None,
        Err(error) => return Err(error.into()),
    };
    if command.as_deref() == Some("mcp-stdio") {
        let identity =
            identity.ok_or_else(|| anyhow::anyhow!("mcp-stdio requires CLOUD_ISSUER"))?;
        let instance = env::var("CLOUD_PROVIDER_INSTANCE").unwrap_or_else(|_| INSTANCE.into());
        let provider_configured = env::var_os("CLOUD_PROVIDER_ENDPOINT").is_some()
            || (cfg!(feature = "fixture") && env::var_os("FIXTURE_DSN").is_some());
        let offering = (provider_configured
            && env::var("CLOUD_PROVIDER_DRAIN").as_deref() != Ok("1"))
        .then_some(instance);
        let store = Store::open(&dsn, offering).await?;
        return mcp::stdio_session(Api(store), identity, &env::var("CLOUD_MCP_TOKEN")?).await;
    }
    anyhow::ensure!(command.is_none(), "unknown command");
    let instance = env::var("CLOUD_PROVIDER_INSTANCE").unwrap_or_else(|_| INSTANCE.into());
    anyhow::ensure!(
        (1..=64).contains(&instance.len())
            && instance
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')),
        "invalid provider instance identifier"
    );
    let provider = configured_provider().await?;
    if let Some(provider) = &provider {
        match provider.inspect().await {
            Ok(caps) => anyhow::ensure!(
                caps.contract == provider::CONTRACT && caps.max_replicas >= provider::MAX_REPLICAS,
                "incompatible provider capability"
            ),
            Err(_) => {
                tracing::warn!("provider unavailable at startup; durable operations will retry")
            }
        }
    }
    let offering = (env::var("CLOUD_PROVIDER_DRAIN").as_deref() != Ok("1"))
        .then(|| provider.as_ref().map(|_| instance.clone()))
        .flatten();
    let store = Store::open(&dsn, offering).await?;
    if let Some(provider) = provider {
        tokio::spawn(worker::run(store.clone(), instance, provider));
    }

    let listen = local_address("CLOUD_HTTP_LISTEN", "127.0.0.1:8080")?;
    let mut router = Router::new()
        .route(
            "/healthz",
            get(|State(store): State<Store>| async move { store.healthy().await.map(|()| "ok") }),
        )
        .with_state(store.clone());
    if let Some(identity) = identity {
        let origin = env::var("CLOUD_PUBLIC_ORIGIN").unwrap_or_else(|_| format!("http://{listen}"));
        let url = reqwest::Url::parse(&origin)?;
        anyhow::ensure!(
            url.origin().ascii_serialization() == origin,
            "CLOUD_PUBLIC_ORIGIN must be the exact public origin"
        );
        let authority = url[url::Position::BeforeHost..url::Position::AfterPort].to_owned();
        let api = Api(store);
        if env::var("CLOUD_REST_DISABLED").as_deref() != Ok("1") {
            router = router.merge(http::router(api.clone(), identity.clone())?);
        }
        router = router
            .merge(socket::router(
                api.clone(),
                identity.clone(),
                origin.clone(),
            ))
            .merge(mcp::router(
                api.clone(),
                identity.clone(),
                origin,
                authority,
            )?);
        if env::var("CLOUD_GRPC_DISABLED").as_deref() != Ok("1") {
            let grpc_listen = local_address("CLOUD_GRPC_LISTEN", "127.0.0.1:8081")?;
            let listener = tokio::net::TcpListener::bind(grpc_listen).await?;
            let grpc = Grpc { api, identity };
            let serving = tonic::transport::Server::builder()
                .concurrency_limit_per_connection(32)
                .add_service(AppsServer::new(grpc.clone()).max_decoding_message_size(16_384))
                .add_service(OperationsServer::new(grpc).max_decoding_message_size(16_384))
                .serve_with_incoming(tokio_stream::wrappers::TcpListenerStream::new(listener));
            let http = serve_http(listen, router);
            tokio::select! {
                result = serving => result?,
                result = http => result?,
                result = tokio::signal::ctrl_c() => result?,
            }
            return Ok(());
        }
    }
    tokio::select! {
        result = serve_http(listen, router) => result?,
        result = tokio::signal::ctrl_c() => result?,
    }
    Ok(())
}

async fn serve_http(address: SocketAddr, router: Router) -> std::io::Result<()> {
    let listener = tokio::net::TcpListener::bind(address).await?;
    let router = router.layer(middleware::from_fn_with_state(
        Arc::new(tokio::sync::Semaphore::new(64)),
        admit_http,
    ));
    axum::serve(listener, router).await
}

async fn admit_http(
    State(capacity): State<Arc<tokio::sync::Semaphore>>,
    request: Request,
    next: Next,
) -> Response {
    let unavailable = || Error::from(wire::cloud::FailureCode::Unavailable).into_response();
    let Ok(_permit) = capacity.try_acquire() else {
        return unavailable();
    };
    tokio::time::timeout(Duration::from_secs(8), next.run(request))
        .await
        .unwrap_or_else(|_| unavailable())
}

fn local_address(name: &str, fallback: &str) -> anyhow::Result<SocketAddr> {
    let address: SocketAddr = env::var(name).unwrap_or_else(|_| fallback.into()).parse()?;
    anyhow::ensure!(
        address.ip().is_loopback(),
        "{name} must bind to loopback; configure a TLS proxy for remote access"
    );
    Ok(address)
}

async fn configured_provider() -> anyhow::Result<Option<Box<dyn Provider>>> {
    let endpoint = env::var("CLOUD_PROVIDER_ENDPOINT").ok();
    let fixture = env::var("FIXTURE_DSN").ok();
    match (endpoint, fixture) {
        (Some(_), Some(_)) => anyhow::bail!("choose one provider for this installation"),
        (Some(endpoint), None) => Ok(Some(Box::new(Remote::new(
            endpoint,
            &env::var("PROVIDER_TOKEN")?,
        )?))),
        #[cfg(feature = "fixture")]
        (None, Some(dsn)) => Ok(Some(Box::new(
            provider::fixture::Fixture::open(&dsn).await?,
        ))),
        #[cfg(not(feature = "fixture"))]
        (None, Some(_)) => anyhow::bail!("this build excludes the native fixture"),
        (None, None) => Ok(None),
    }
}
