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
    application::{api::Api, worker, workload_logs::WorkloadLogs},
    domain::{App, Error, Operation, Project},
    extension::{self, ConfiguredExtension, Dispatcher},
    identity::{Identity, IdentityBinding},
    storage::postgres::{
        ExtensionChange, PostgresBuildQueue, PostgresGithubReports, PostgresJobStore,
        PostgresStore, ProviderState, migrate,
    },
    transport::{
        accounts, app_domains, build_hooks, file_areas, github_console, grpc::Grpc, http, mcp,
        mcp_delegations, socket, workload_exchange,
    },
};
use tokio::sync::watch;
use tracing_subscriber::{
    Layer as _, filter::Targets, layer::SubscriberExt as _, util::SubscriberInitExt as _,
};
use wire::cloud::{
    AppId, OperationId, ProjectId, apps_server::AppsServer, operations_server::OperationsServer,
};
use wire::private::Capabilities;

mod config;

const INSTANCE: &str = "reference-container-v1";
const SOCKET_CAPACITY: u32 = 128;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let log_targets = env::var("RUST_LOG")
        .ok()
        .and_then(|value| value.parse::<Targets>().ok())
        .unwrap_or_else(|| Targets::new().with_default(tracing::Level::INFO));
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::fmt::layer()
                .with_writer(std::io::stderr)
                .with_filter(log_targets),
        )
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
    if command.as_deref() == Some("queue-metrics") {
        anyhow::ensure!(args.next().is_none(), "usage: server queue-metrics");
        let snapshot =
            server::storage::postgres::queue_metrics::snapshot(&env::var("CLOUD_METRICS_DSN")?)
                .await?;
        print!("{snapshot}");
        return Ok(());
    }
    if matches!(command.as_deref(), Some("config-import" | "config-serve")) {
        use server::storage::postgres::installation_config::InstallationConfig;

        anyhow::ensure!(
            args.next().is_none(),
            "installation configuration commands take no positional arguments"
        );
        let allowed_hosts = env::var("CLOUD_CONFIG_STORAGE_HOSTS").unwrap_or_default();
        let settings =
            InstallationConfig::open(&env::var("CLOUD_CONFIG_DSN")?, &allowed_hosts).await?;
        if command.as_deref() == Some("config-import") {
            let path = config_path
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("config-import requires --config PATH"))?;
            let fields = config::managed_seed(&config::read_seed(path)?)?;
            let mut correlation = [0; 16];
            getrandom::fill(&mut correlation)
                .map_err(|_| anyhow::anyhow!("configuration audit ID unavailable"))?;
            let updated = settings.import(fields, &hex::encode(correlation)).await?;
            println!("{}", serde_json::to_string(&updated)?);
        } else {
            let bind = local_address("CLOUD_CONFIG_LISTEN", "127.0.0.1:8090")?;
            let token = env::var_os("CLOUD_CONFIG_TOKEN_FILE").map(PathBuf::from);
            let config = config::Config::load(config_path.as_deref())?;
            let operator = config
                .operator_identity
                .map(|profile| {
                    server::identity::OperatorIdentity::new(
                        profile,
                        Arc::new(server::cache::MemoryJwksCache::default()),
                    )
                })
                .transpose()?;
            let plugin = config
                .extension
                .map(|files| extension::validate(&files.manifest, &files.descriptors))
                .transpose()?;
            let identity_management = config
                .identity_management
                .map(server::identity_management::IdentityManagement::open)
                .transpose()?;
            let api = server::transport::installation_config::operator_router(
                settings.clone(),
                token.as_deref(),
                operator,
                plugin,
                identity_management,
            )?;
            let shutdown = process_shutdown()?;
            let listener = tokio::net::TcpListener::bind(bind).await?;
            let sync = config_path.map(|path| tokio::spawn(sync_config_file(settings, path)));
            let outcome = axum::serve(listener, api)
                .with_graceful_shutdown(async {
                    let _ = shutdown.await;
                })
                .await;
            if let Some(sync) = sync {
                sync.abort();
            }
            outcome?;
        }
        return Ok(());
    }
    if matches!(
        command.as_deref(),
        Some("register-file-area" | "register-file-area-for")
    ) {
        use server::storage::postgres::file_areas::{
            FileAreaRegistration, FileAreaTarget, register_area,
        };

        let input: Vec<_> = args.collect();
        let for_purpose = command.as_deref() == Some("register-file-area-for");
        let (workspace, name, target, root, credential_ref, quota_bytes) = match input.as_slice() {
            [workspace, name, instance, root, credential_ref, quota_bytes] => (
                workspace,
                name,
                if for_purpose {
                    FileAreaTarget::Purpose(instance)
                } else {
                    FileAreaTarget::Instance {
                        name: instance,
                        backend: None,
                    }
                },
                root,
                credential_ref,
                quota_bytes,
            ),
            [
                workspace,
                name,
                backend,
                instance,
                root,
                credential_ref,
                quota_bytes,
            ] if !for_purpose => (
                workspace,
                name,
                FileAreaTarget::Instance {
                    name: instance,
                    backend: Some(backend),
                },
                root,
                credential_ref,
                quota_bytes,
            ),
            _ => anyhow::bail!(
                "usage: server register-file-area WORKSPACE NAME INSTANCE ROOT CREDENTIAL_REF QUOTA_BYTES (use register-file-area-for with PURPOSE instead of INSTANCE)"
            ),
        };
        let config = config::Config::load(config_path.as_deref())?;
        let registration = FileAreaRegistration {
            workspace: wire::id::parse(workspace)
                .ok_or_else(|| anyhow::anyhow!("invalid workspace ID"))?,
            name,
            target,
            root,
            credential_ref,
            quota_bytes: quota_bytes.parse()?,
        };
        let area = register_area(
            &env::var("CLOUD_ADMIN_DSN")?,
            registration,
            config.file_storage.as_ref(),
        )
        .await?;
        println!("{}", serde_json::to_string(&area)?);
        return Ok(());
    }
    if command.as_deref() == Some("reconcile-operation") {
        let input: Vec<_> = args.collect();
        let [project, operation, generation, reason] = input.as_slice() else {
            anyhow::bail!("usage: server reconcile-operation PROJECT OPERATION GENERATION REASON");
        };
        let receipt = PostgresStore::reconcile_operation(
            &env::var("CLOUD_OPERATOR_DSN")?,
            Project::parse(Some(ProjectId {
                value: project.clone(),
            }))?,
            Operation::parse(Some(OperationId {
                value: operation.clone(),
            }))?,
            generation.parse()?,
            reason,
        )
        .await?;
        println!("{receipt}");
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
    if command.as_deref() == Some("set-project-display") {
        let input: Vec<_> = args.collect();
        let [project, name, icon] = input.as_slice() else {
            anyhow::bail!("usage: server set-project-display PROJECT NAME ICON");
        };
        PostgresStore::open_admin(&env::var("CLOUD_ADMIN_DSN")?)
            .await?
            .set_project_display(
                Project::parse(Some(ProjectId {
                    value: project.clone(),
                }))?,
                name,
                icon,
            )
            .await?;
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

    if command.as_deref() == Some("init-build-webhook") {
        let input: Vec<_> = args.collect();
        let [project, app] = input.as_slice() else {
            anyhow::bail!("usage: server init-build-webhook PROJECT APP");
        };
        let project = Project::parse(Some(ProjectId {
            value: project.clone(),
        }))?;
        let app = App::parse(Some(AppId { value: app.clone() }))?;
        let principal = PostgresStore::open_admin(&env::var("CLOUD_ADMIN_DSN")?)
            .await?
            .init_webhook_actor(project, app)
            .await?;
        println!("{principal}");
        return Ok(());
    }

    if let Some(
        verb @ ("grant-app-logs" | "revoke-app-logs" | "grant-build-logs" | "revoke-build-logs"),
    ) = command.as_deref()
    {
        let input: Vec<_> = args.collect();
        let [project, app, subject] = input.as_slice() else {
            anyhow::bail!("usage: server {verb} PROJECT APP SUBJECT");
        };
        let project = Project::parse(Some(ProjectId {
            value: project.clone(),
        }))?;
        let app = App::parse(Some(AppId { value: app.clone() }))?;
        let issuer = env::var("CLOUD_ISSUER")?;
        let identity = IdentityBinding::new(&issuer, subject)?;
        let admin = PostgresStore::open_admin(&env::var("CLOUD_ADMIN_DSN")?).await?;
        if verb.ends_with("build-logs") {
            admin
                .change_build_log_grant(project, app, identity, verb == "grant-build-logs")
                .await?;
        } else {
            admin
                .change_workload_log_grant(project, app, identity, verb == "grant-app-logs")
                .await?;
        }
        return Ok(());
    }

    let mut config = config::Config::load(config_path.as_deref())?;
    if command.as_deref() == Some("domain-route-worker") {
        anyhow::ensure!(
            args.next().is_none(),
            "usage: server --config PATH domain-route-worker"
        );
        let domains = config.app_domains.ok_or_else(|| {
            anyhow::anyhow!("domain-route-worker requires app_domains configuration")
        })?;
        let signal = process_shutdown()?;
        let instance = provider_instance()?;
        let provider = configured_provider()
            .await?
            .ok_or_else(|| anyhow::anyhow!("domain-route-worker requires a configured provider"))?;
        let caps = provider_capabilities(&*provider).await?;
        anyhow::ensure!(
            caps.is_some_and(|caps| caps.domain_routes),
            "provider has no verified domain route capability"
        );
        let store = server::storage::postgres::domain_routes::PostgresDomainRoutes::open(
            &env::var("CLOUD_WORKER_DSN")?,
        )
        .await?;
        let proof = server::application::domain_proof::DomainProof::new(domains.dns_resolver)?;
        let (stop, receiver) = watch::channel(());
        return drain_worker(
            "domain routes",
            signal,
            stop,
            server::application::domain_routing::run(
                store,
                instance,
                Arc::from(provider),
                proof,
                receiver,
            ),
            Duration::from_secs(12),
        )
        .await;
    }
    if command.as_deref() == Some("worker") {
        anyhow::ensure!(
            args.next().is_none(),
            "usage: server [--config PATH] worker"
        );
        let instance = provider_instance()?;
        let shutdown = process_shutdown()?;
        let provider = configured_provider()
            .await?
            .ok_or_else(|| anyhow::anyhow!("worker requires a configured provider"))?;
        provider_capabilities(&*provider).await?;
        let jobs = PostgresJobStore::open(&env::var("CLOUD_WORKER_DSN")?).await?;
        let concurrency = jobs
            .configured_concurrency()
            .await?
            .map_or_else(|| config.worker_concurrency(), Ok)?;
        return worker::run(
            Arc::new(jobs),
            instance,
            Arc::from(provider),
            concurrency,
            shutdown,
        )
        .await;
    }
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
    let build_sources = config
        .builds
        .take()
        .map(|settings| settings.validate().map(Arc::new))
        .transpose()?;
    if command.as_deref() == Some("github-report-worker") {
        anyhow::ensure!(
            args.next().is_none(),
            "usage: server --config PATH github-report-worker"
        );
        let signal = process_shutdown()?;
        let sources =
            build_sources.ok_or_else(|| anyhow::anyhow!("configure builds in --config PATH"))?;
        let queue = PostgresGithubReports::open(&env::var("CLOUD_REPORTER_DSN")?).await?;
        let (stop, receiver) = watch::channel(());
        return drain_worker(
            "github reporter",
            signal,
            stop,
            server::application::github_reports::run(&queue, &sources, receiver),
            Duration::from_secs(60),
        )
        .await;
    }
    let dsn = env::var("CLOUD_DSN")?;
    if command.as_deref() == Some("build-worker") {
        anyhow::ensure!(
            args.next().is_none(),
            "usage: server --config PATH build-worker"
        );
        let signal = process_shutdown()?;
        let sources =
            build_sources.ok_or_else(|| anyhow::anyhow!("configure builds in --config PATH"))?;
        let store = PostgresStore::open(&dsn, None)
            .await?
            .with_build_sources(Some(sources.clone()));
        let worker = PostgresBuildQueue::open(&env::var("CLOUD_BUILDER_DSN")?).await?;
        let (stop, receiver) = watch::channel(());
        return drain_worker(
            "build worker",
            signal,
            stop,
            server::application::builds::run(&store, &worker, &sources, receiver),
            Duration::from_secs(430),
        )
        .await;
    }
    let cache = config.jwks_cache()?;
    let identity = match env::var("CLOUD_ISSUER") {
        Ok(issuer) => Some(Identity::new_with_accounts(
            issuer,
            env::var("CLOUD_API_AUDIENCE")?,
            env::var("CLOUD_MCP_AUDIENCE")?,
            cache,
            config.accounts.take(),
            config
                .mcp_delegations
                .as_ref()
                .map(|settings| settings.client_id.clone()),
            config.operator_identity.as_ref(),
        )?),
        Err(env::VarError::NotPresent) => None,
        Err(error) => return Err(error.into()),
    };
    anyhow::ensure!(config.accounts.is_none(), "accounts requires CLOUD_ISSUER");
    anyhow::ensure!(
        config.mcp_delegations.is_none()
            || identity.as_ref().is_some_and(Identity::accounts_enabled),
        "MCP delegations require the account identity profile"
    );
    let mut max_replicas = match env::var("CLOUD_PROVIDER_MAX_REPLICAS") {
        Ok(value) => value.parse::<u32>()?,
        Err(env::VarError::NotPresent) => provider::MAX_REPLICAS,
        Err(error) => return Err(error.into()),
    };
    anyhow::ensure!(
        (1..=provider::MAX_REPLICAS).contains(&max_replicas),
        "invalid provider replica limit"
    );
    let stdio = command.as_deref() == Some("mcp-stdio");
    let api_only = command.as_deref() == Some("api");
    anyhow::ensure!(command.is_none() || stdio || api_only, "unknown command");
    anyhow::ensure!(
        !api_only || args.next().is_none(),
        "usage: server [--config PATH] api"
    );
    anyhow::ensure!(
        config.extension.is_none() || identity.is_some(),
        "extension requires an issuer"
    );
    let instance = provider_instance()?;
    let fixture_stdio = stdio
        && env::var_os("CLOUD_PROVIDER_ENDPOINT").is_none()
        && cfg!(feature = "fixture")
        && env::var_os("FIXTURE_DSN").is_some();
    let provider: Option<Arc<dyn Provider>> = if fixture_stdio {
        None
    } else {
        configured_provider().await?.map(Arc::from)
    };
    let mut private_http = false;
    if let Some(provider) = &provider
        && let Some(caps) = provider_capabilities(&**provider).await?
    {
        max_replicas = max_replicas.min(caps.max_replicas);
        private_http = caps.private_http;
    }
    let offering = (env::var("CLOUD_PROVIDER_DRAIN").as_deref() != Ok("1")
        && (provider.is_some() || fixture_stdio))
        .then(|| instance.clone());
    let store = Arc::new(
        PostgresStore::open(&dsn, offering)
            .await?
            .with_replica_limit(max_replicas)
            .with_private_http(private_http.then(|| instance.clone()))
            .with_build_sources(build_sources),
    );
    if stdio {
        let identity =
            identity.ok_or_else(|| anyhow::anyhow!("mcp-stdio requires CLOUD_ISSUER"))?;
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

    let rest_enabled = env::var("CLOUD_REST_DISABLED").as_deref() != Ok("1");
    let grpc_enabled = env::var("CLOUD_GRPC_DISABLED").as_deref() != Ok("1");
    anyhow::ensure!(
        !config.workload_exchange
            || (rest_enabled && identity.as_ref().is_some_and(Identity::accounts_enabled)),
        "workload exchange requires the account REST API"
    );
    let signal = process_shutdown()?;
    let (stop, receiver) = watch::channel(());
    let logs = provider
        .as_ref()
        .map(|provider| WorkloadLogs::new(store.clone(), instance.clone(), provider.clone()));
    let mut embedded_worker = if let Some(provider) = provider.filter(|_| !api_only) {
        let jobs = PostgresJobStore::open(&env::var("CLOUD_WORKER_DSN")?).await?;
        let concurrency = jobs
            .configured_concurrency()
            .await?
            .map_or_else(|| config.worker_concurrency(), Ok)?;
        let worker_stop = receiver.clone();
        Some(tokio::spawn(async move {
            worker::run(Arc::new(jobs), instance, provider, concurrency, async {
                wait_for_shutdown(worker_stop).await;
                Ok(())
            })
            .await
        }))
    } else {
        None
    };

    let listen = local_address("CLOUD_HTTP_LISTEN", "127.0.0.1:8080")?;
    let mut router = Router::new()
        .route(
            "/healthz",
            get(|State(store): State<Arc<PostgresStore>>| async move {
                store.healthy().await.map(|()| "ok")
            }),
        )
        .with_state(store.clone());
    let mut grpc_server = None;
    let socket_connections = Arc::new(tokio::sync::Semaphore::new(SOCKET_CAPACITY as usize));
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
        let api = Api::new(store.clone());
        if let Some(delegations) = config.mcp_delegations {
            anyhow::ensure!(rest_enabled, "MCP delegations require the account REST API");
            router = router.merge(
                mcp_delegations::router(store.clone(), identity.clone(), delegations).await?,
            );
        }
        if rest_enabled {
            if identity.accounts_enabled() {
                router = router
                    .merge(accounts::router(store.clone(), identity.clone()).layer(
                        axum::Extension(workload_exchange::Availability(config.workload_exchange)),
                    ))
                    .merge(file_areas::router(store.clone(), identity.clone()));
            }
            if config.workload_exchange {
                router = router.merge(workload_exchange::router(store.clone())?);
            }
            if let Some(domains) = config.app_domains {
                router = router.merge(app_domains::router(
                    store.clone(),
                    identity.clone(),
                    app_domains::AppDomains::new(domains.allow_site, domains.dns_resolver)?,
                ));
            }
            router = router
                .merge(build_hooks::webhook_router(store.clone()))
                .merge(build_hooks::logs_router(store.clone(), identity.clone()));
            if let Some(github) = config.github_console {
                router = router.merge(github_console::router(
                    store.clone(),
                    identity.clone(),
                    github,
                )?);
            }
            router = router.merge(http::router(api.clone(), identity.clone())?);
            if let Some(logs) = logs.clone() {
                router = router.merge(http::workload_logs_router(logs, identity.clone()));
            }
            if let Some(extension) = &extension {
                router = router.merge(extension.clone().rest_router(identity.clone()));
            }
            router = router.merge(extension::project_tools_router(
                extension.clone(),
                identity.clone(),
            ));
        }
        router = router
            .merge(socket::router(
                store,
                identity.clone(),
                origin.clone(),
                extension.clone(),
                logs,
                receiver.clone(),
                socket_connections.clone(),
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
                stop: receiver.clone(),
            };
            let routes = tonic::service::Routes::new(
                AppsServer::new(grpc.clone()).max_decoding_message_size(16_384),
            )
            .add_service(OperationsServer::new(grpc).max_decoding_message_size(16_384));
            let routes = match extension {
                Some(extension) => extension.grpc_routes(identity, routes),
                None => routes,
            };
            grpc_server = Some((listener, routes));
        }
    }
    let grpc_stop = receiver.clone();
    let grpc = async move {
        if let Some((listener, routes)) = grpc_server {
            tonic::transport::Server::builder()
                .concurrency_limit_per_connection(32)
                .add_routes(routes)
                .serve_with_incoming_shutdown(
                    tokio_stream::wrappers::TcpListenerStream::new(listener),
                    wait_for_shutdown(grpc_stop),
                )
                .await?;
        }
        Ok::<(), anyhow::Error>(())
    };
    let http = async {
        serve_http(listen, router, receiver)
            .await
            .map_err(anyhow::Error::from)
    };
    let serving = async {
        tokio::try_join!(http, grpc)?;
        let _all_connections = socket_connections.acquire_many(SOCKET_CAPACITY).await?;
        Ok::<(), anyhow::Error>(())
    };
    tokio::pin!(serving);
    let outcome = tokio::select! {
        result = &mut serving => {
            drop(stop);
            result
        }
        result = async {
            if let Some(worker) = &mut embedded_worker {
                worker.await
            } else {
                std::future::pending().await
            }
        } => {
            drop(stop);
            embedded_worker = None;
            result??;
            Err(anyhow::anyhow!("embedded provisioning worker exited unexpectedly"))
        }
        result = signal => {
            drop(stop);
            tracing::info!("draining API listeners");
            let drained = tokio::time::timeout(Duration::from_secs(12), &mut serving).await;
            result?;
            match drained {
                Ok(result) => result,
                Err(_) => {
                    tracing::warn!("API drain deadline reached with open connections");
                    Ok(())
                }
            }
        }
    };
    if let Some(worker) = embedded_worker {
        worker.await??;
    }
    outcome
}

async fn serve_http(
    address: SocketAddr,
    router: Router,
    stop: watch::Receiver<()>,
) -> std::io::Result<()> {
    let listener = tokio::net::TcpListener::bind(address).await?;
    let router = router.layer(middleware::from_fn_with_state(
        Arc::new(tokio::sync::Semaphore::new(64)),
        admit_http,
    ));
    axum::serve(listener, router)
        .with_graceful_shutdown(wait_for_shutdown(stop))
        .await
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

async fn provider_capabilities(provider: &dyn Provider) -> anyhow::Result<Option<Capabilities>> {
    let Ok(caps) = provider.inspect().await else {
        tracing::warn!("provider unavailable at startup; durable operations will retry");
        return Ok(None);
    };
    anyhow::ensure!(
        matches!(
            caps.contract.as_str(),
            provider::CONTRACT | provider::PROJECT_SCOPED_CONTRACT
        ) && caps.max_replicas > 0,
        "incompatible provider capability"
    );
    Ok(Some(caps))
}

fn provider_instance() -> anyhow::Result<String> {
    let instance = env::var("CLOUD_PROVIDER_INSTANCE").unwrap_or_else(|_| INSTANCE.into());
    anyhow::ensure!(
        (1..=64).contains(&instance.len())
            && instance
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')),
        "invalid provider instance identifier"
    );
    Ok(instance)
}

async fn sync_config_file(
    settings: server::storage::postgres::installation_config::InstallationConfig,
    path: PathBuf,
) {
    use server::storage::postgres::installation_config::SaveError;

    let mut timer = tokio::time::interval(Duration::from_secs(2));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_seen = None;
    loop {
        timer.tick().await;
        let Ok(bytes) = config::read_seed(&path) else {
            continue;
        };
        if last_seen.as_ref() == Some(&bytes) {
            continue;
        }
        let Ok(fields) = config::managed_seed(&bytes) else {
            tracing::warn!("managed configuration seed is invalid");
            last_seen = Some(bytes);
            continue;
        };
        let mut correlation = [0; 16];
        if getrandom::fill(&mut correlation).is_err() {
            continue;
        }
        let request_id = hex::encode(correlation);
        match settings.import(fields, &request_id).await {
            Ok(_) => {}
            Err(SaveError::Storage(_)) => {
                tracing::warn!(%request_id, "configuration import temporarily unavailable");
                continue;
            }
            Err(error) => {
                tracing::warn!(%request_id, %error, "configuration seed rejected, keeping database settings")
            }
        }
        last_seen = Some(bytes);
    }
}

async fn wait_for_shutdown(mut stop: watch::Receiver<()>) {
    let _ = stop.changed().await;
}

async fn drain_worker(
    process: &str,
    signal: impl Future<Output = std::io::Result<()>>,
    stop: watch::Sender<()>,
    worker: impl Future<Output = anyhow::Result<()>>,
    deadline: Duration,
) -> anyhow::Result<()> {
    tokio::pin!(worker);
    tokio::select! {
        result = &mut worker => result,
        result = signal => {
            drop(stop);
            tracing::info!(process, "draining worker");
            let drained = tokio::time::timeout(deadline, worker).await;
            result?;
            drained.map_err(|_| anyhow::anyhow!("{process} drain deadline exceeded"))??;
            tracing::info!(process, "worker stopped");
            Ok(())
        }
    }
}

fn process_shutdown() -> std::io::Result<impl Future<Output = std::io::Result<()>>> {
    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    Ok(async move {
        #[cfg(unix)]
        tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = terminate.recv() => Ok(()),
        }
        #[cfg(not(unix))]
        tokio::signal::ctrl_c().await
    })
}
