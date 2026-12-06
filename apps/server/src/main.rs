use std::{env, net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use axum::{
    Router,
    extract::{Request, State},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use provider::{Provider, Remote};
use server::{
    application::{api::Api, worker},
    domain::{Error, Project},
    extension::{self, ConfiguredExtension, Dispatcher},
    identity::{Identity, IdentityBinding},
    storage::postgres::{ExtensionChange, PostgresJobStore, PostgresStore, ProviderState, migrate},
    transport::{grpc::Grpc, http, mcp, socket},
};
use wire::cloud::{ProjectId, apps_server::AppsServer, operations_server::OperationsServer};

mod config;

const INSTANCE: &str = "reference-container-v1";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let mut args = env::args().skip(1).peekable();
    let config_path = if args.next_if(|argument| argument == "--config").is_some() {
        Some(PathBuf::from(args.next().ok_or_else(|| {
            anyhow::anyhow!("--config requires a YAML path")
        })?))
    } else {
        None
    };
    let command = args.next();
    if matches!(
        command.as_deref(),
        Some("validate-extension" | "describe-extension")
    ) {
        let input: Vec<_> = args.collect();
        let [manifest, descriptors] = input.as_slice() else {
            anyhow::bail!("usage: server validate-extension MANIFEST DESCRIPTORS");
        };
        let extension = extension::validate(manifest.as_ref(), descriptors.as_ref())?;
        if command.as_deref() == Some("describe-extension") {
            println!("{}", serde_json::to_string_pretty(&extension.reference()?)?);
        } else {
            println!(
                "{} requires project permission {}",
                extension.rpc(),
                extension.permission()
            );
        }
        return Ok(());
    }
    if command.as_deref() == Some("migrate") {
        anyhow::ensure!(args.next().is_none(), "usage: server migrate");
        migrate(&env::var("CLOUD_ADMIN_DSN")?).await?;
        println!("Cloud schema is up to date");
        return Ok(());
    }
    if command.as_deref() == Some("bootstrap") {
        let input: Vec<_> = args.collect();
        let [subject, quota] = input.as_slice() else {
            anyhow::bail!("usage: server bootstrap SUBJECT QUOTA");
        };
        let project = PostgresStore::open_admin(&env::var("CLOUD_ADMIN_DSN")?)
            .await?
            .bootstrap_project(&env::var("CLOUD_ISSUER")?, subject, quota.parse()?)
            .await?;
        println!("{project}");
        return Ok(());
    }

    if command.as_deref() == Some("link-identity") {
        let input: Vec<_> = args.collect();
        let [source_issuer, source_subject, target_issuer, target_subject] = input.as_slice()
        else {
            anyhow::bail!(
                "usage: server link-identity SOURCE_ISSUER SOURCE_SUBJECT TARGET_ISSUER TARGET_SUBJECT"
            );
        };
        let source = IdentityBinding::new(source_issuer, source_subject)?;
        let target = IdentityBinding::new(target_issuer, target_subject)?;
        let principal = PostgresStore::open_admin(&env::var("CLOUD_ADMIN_DSN")?)
            .await?
            .link_identity(source, target)
            .await?;
        println!("{principal}");
        return Ok(());
    }

    let mut config = config::Config::load(config_path.as_deref())?;
    if command.as_deref() == Some("extension") {
        let files = config
            .extension
            .take()
            .ok_or_else(|| anyhow::anyhow!("configure extension in --config PATH"))?;
        let extension = ConfiguredExtension::load(files)?;
        let input: Vec<_> = args.collect();
        let input: Vec<_> = input.iter().map(String::as_str).collect();
        let issuer;
        let previous;
        let change = match input.as_slice() {
            ["install"] => ExtensionChange::Install(extension.provider(None)?),
            ["add-provider", instance] => {
                ExtensionChange::AddProvider(extension.provider(Some(instance))?)
            }
            ["remove-provider", instance] => {
                ExtensionChange::RemoveProvider(extension.provider(Some(instance))?)
            }
            [
                verb @ ("enable-provider" | "disable-provider" | "drain-provider"),
                instance @ ..,
            ] if instance.len() <= 1 => {
                let state = match *verb {
                    "enable-provider" => ProviderState::Active,
                    "drain-provider" => ProviderState::Draining,
                    _ => ProviderState::Disabled,
                };
                ExtensionChange::Provider(extension.provider(instance.first().copied())?, state)
            }
            ["upgrade", manifest, descriptor] => {
                previous = extension::validate(manifest.as_ref(), descriptor.as_ref())?;
                extension.check_upgrade(&previous)?;
                ExtensionChange::Upgrade {
                    previous_sha256: previous.manifest_sha256(),
                }
            }
            ["retire-version"] => ExtensionChange::RetireRevision,
            ["restore-version"] => ExtensionChange::RestoreRevision,
            [verb @ ("grant" | "revoke"), project, subject] => {
                issuer = env::var("CLOUD_ISSUER")?;
                ExtensionChange::Grant {
                    project: Project::parse(Some(ProjectId {
                        value: (*project).to_owned(),
                    }))?,
                    identity: IdentityBinding::new(&issuer, subject)?,
                    enabled: *verb == "grant",
                }
            }
            _ => anyhow::bail!(
                "usage: server --config PATH extension install|add-provider INSTANCE|enable-provider [INSTANCE]|drain-provider [INSTANCE]|disable-provider [INSTANCE]|remove-provider INSTANCE|upgrade OLD_MANIFEST OLD_DESCRIPTOR|retire-version|restore-version|grant PROJECT SUBJECT|revoke PROJECT SUBJECT"
            ),
        };
        PostgresStore::open_admin(&env::var("CLOUD_ADMIN_DSN")?)
            .await?
            .change_extension(extension.binding(), change)
            .await?;
        return Ok(());
    }
    let dsn = env::var("CLOUD_DSN")?;
    let cache = config.jwks_cache()?;
    let identity = match env::var("CLOUD_ISSUER") {
        Ok(issuer) => Some(Identity::new(
            issuer,
            env::var("CLOUD_API_AUDIENCE")?,
            env::var("CLOUD_MCP_AUDIENCE")?,
            cache,
        )?),
        Err(env::VarError::NotPresent) => None,
        Err(error) => return Err(error.into()),
    };
    let mut max_replicas = match env::var("CLOUD_PROVIDER_MAX_REPLICAS") {
        Ok(value) => value.parse::<u32>()?,
        Err(env::VarError::NotPresent) => provider::MAX_REPLICAS,
        Err(error) => return Err(error.into()),
    };
    anyhow::ensure!(
        (1..=provider::MAX_REPLICAS).contains(&max_replicas),
        "invalid provider replica limit"
    );
    if command.as_deref() == Some("mcp-stdio") {
        let identity =
            identity.ok_or_else(|| anyhow::anyhow!("mcp-stdio requires CLOUD_ISSUER"))?;
        let instance = env::var("CLOUD_PROVIDER_INSTANCE").unwrap_or_else(|_| INSTANCE.into());
        let provider_configured = env::var_os("CLOUD_PROVIDER_ENDPOINT").is_some()
            || (cfg!(feature = "fixture") && env::var_os("FIXTURE_DSN").is_some());
        let offering = (provider_configured
            && env::var("CLOUD_PROVIDER_DRAIN").as_deref() != Ok("1"))
        .then_some(instance);
        let store = Arc::new(
            PostgresStore::open(&dsn, offering)
                .await?
                .with_replica_limit(max_replicas),
        );
        let extension = config
            .extension
            .map(|files| ConfiguredExtension::load(files)?.connect(store.clone()))
            .transpose()?;
        return mcp::stdio_session(
            Api::new(store),
            identity,
            &env::var("CLOUD_MCP_TOKEN")?,
            extension,
        )
        .await;
    }
    anyhow::ensure!(command.is_none(), "unknown command");
    let rest_enabled = env::var("CLOUD_REST_DISABLED").as_deref() != Ok("1");
    let grpc_enabled = env::var("CLOUD_GRPC_DISABLED").as_deref() != Ok("1");
    anyhow::ensure!(
        config.extension.is_none() || identity.is_some(),
        "extension requires an issuer"
    );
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
            Ok(caps) => {
                anyhow::ensure!(
                    caps.contract == provider::CONTRACT && caps.max_replicas > 0,
                    "incompatible provider capability"
                );
                max_replicas = max_replicas.min(caps.max_replicas);
            }
            Err(_) => {
                tracing::warn!("provider unavailable at startup; durable operations will retry")
            }
        }
    }
    let offering = (env::var("CLOUD_PROVIDER_DRAIN").as_deref() != Ok("1"))
        .then(|| provider.as_ref().map(|_| instance.clone()))
        .flatten();
    let store = Arc::new(
        PostgresStore::open(&dsn, offering)
            .await?
            .with_replica_limit(max_replicas),
    );
    if let Some(provider) = provider {
        let jobs = PostgresJobStore::open(&env::var("CLOUD_WORKER_DSN")?).await?;
        tokio::spawn(worker::run(Arc::new(jobs), instance, provider));
    }

    let listen = local_address("CLOUD_HTTP_LISTEN", "127.0.0.1:8080")?;
    let mut router = Router::new()
        .route(
            "/healthz",
            get(|State(store): State<Arc<PostgresStore>>| async move {
                store.healthy().await.map(|()| "ok")
            }),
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
        let extension: Option<Arc<Dispatcher>> = config
            .extension
            .map(|files| ConfiguredExtension::load(files)?.connect(store.clone()))
            .transpose()?;
        let api = Api::new(store);
        if rest_enabled {
            router = router.merge(http::router(api.clone(), identity.clone())?);
            if let Some(extension) = &extension {
                router = router.merge(extension.clone().rest_router(identity.clone()));
            }
        }
        router = router
            .merge(socket::router(
                api.clone(),
                identity.clone(),
                origin.clone(),
                extension.clone(),
            ))
            .merge(mcp::router(
                api.clone(),
                identity.clone(),
                origin,
                authority,
                extension.clone(),
            )?);
        if grpc_enabled {
            let grpc_listen = local_address("CLOUD_GRPC_LISTEN", "127.0.0.1:8081")?;
            let listener = tokio::net::TcpListener::bind(grpc_listen).await?;
            let grpc = Grpc {
                api,
                identity: identity.clone(),
            };
            let routes = tonic::service::Routes::new(
                AppsServer::new(grpc.clone()).max_decoding_message_size(16_384),
            )
            .add_service(OperationsServer::new(grpc).max_decoding_message_size(16_384));
            let routes = match extension {
                Some(extension) => extension.grpc_routes(identity, routes),
                None => routes,
            };
            let serving = tonic::transport::Server::builder()
                .concurrency_limit_per_connection(32)
                .add_routes(routes)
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
