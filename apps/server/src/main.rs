use spitzli_postgres::{
    PostgresBuildQueue, PostgresGithubReports, PostgresJobStore, PostgresStore, migrate,
};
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
    domain::{App, Operation, Project},
    extension::{self, ConfiguredExtension, Dispatcher},
    identity::{Identity, IdentityBinding},
    storage::{CoreStore, ExtensionChange, InstallationStore, ProviderState},
    transport::{
        accounts, build_hooks, connect, file_areas, github_console, http, mcp, mcp_delegations,
        rpc, socket, workload_exchange,
    },
};
use tokio::sync::watch;
use wire::cloud::{AppId, OperationId, ProjectId};
use wire::hosting::Capabilities;

mod config;
mod event_dispatch;
mod identity_plugins;
mod instance_worker;
mod mail;
mod saas;

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

const INSTANCE: &str = "reference-container-v1";
const SOCKET_CAPACITY: u32 = 128;
const RATE_LIMIT_MAX_REQUESTS: u32 = 600;
const RATE_LIMIT_WINDOW: Duration = Duration::from_secs(60);
const RATE_LIMIT_MAX_KEYS: usize = 65_536;
const HTTP_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(75);
const HTTP_MAX_HEADER_BYTES: usize = 64 * 1024;

fn connect_extensions(
    config: &mut config::Config,
    store: &Arc<dyn CoreStore>,
) -> anyhow::Result<Arc<[Arc<Dispatcher>]>> {
    ConfiguredExtension::load_all(config.take_extensions())?
        .into_iter()
        .map(|extension| extension.connect(store.clone()))
        .collect::<anyhow::Result<Vec<_>>>()
        .map(Arc::from)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let telemetry = server::telemetry::initialize()?;
    let result = run().await;
    if let Some(provider) = telemetry {
        let _ = tokio::task::spawn_blocking(move || provider.shutdown()).await;
    }
    result
}

async fn run() -> anyhow::Result<()> {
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
    if command.as_deref() == Some("mail-serve") {
        anyhow::ensure!(
            args.next().is_none(),
            "usage: server --config PATH mail-serve"
        );
        let config = config::Config::load(config_path.as_deref())?;
        let runtime = config
            .mail_runtime
            .ok_or_else(|| anyhow::anyhow!("mail_runtime is required"))?;
        let listen = local_address("CLOUD_MAIL_LISTEN", "127.0.0.1:8097")?;
        let queue = spitzli_postgres::mail::Queue::open(&env::var("CLOUD_MAIL_DSN")?).await?;
        let shutdown = process_shutdown()?;
        return mail::serve(runtime, queue, listen, async {
            let _ = shutdown.await;
        })
        .await;
    }
    if command.as_deref() == Some("queue-metrics") {
        anyhow::ensure!(args.next().is_none(), "usage: server queue-metrics");
        let snapshot =
            spitzli_postgres::queue_metrics::snapshot(&env::var("CLOUD_METRICS_DSN")?).await?;
        print!("{snapshot}");
        return Ok(());
    }
    if matches!(
        command.as_deref(),
        Some("config-import" | "config-serve" | "operator-iam-init")
    ) {
        use spitzli_postgres::installation_config::InstallationConfig;

        anyhow::ensure!(
            args.next().is_none(),
            "installation configuration commands take no positional arguments"
        );
        let allowed_hosts = env::var("CLOUD_CONFIG_STORAGE_HOSTS").unwrap_or_default();
        let settings: Arc<dyn InstallationStore> = Arc::new(
            InstallationConfig::open(&env::var("CLOUD_CONFIG_DSN")?, &allowed_hosts).await?,
        );
        if command.as_deref() == Some("config-import") {
            let path = config_path
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("config-import requires --config PATH"))?;
            let (fields, seed) = config::managed_seed(path, &config::read_seed(path)?)?;
            let mut correlation = [0; 16];
            getrandom::fill(&mut correlation)
                .map_err(|_| anyhow::anyhow!("configuration audit ID unavailable"))?;
            let updated = settings
                .import(fields, seed, &hex::encode(correlation))
                .await?;
            println!("{}", serde_json::to_string(&updated)?);
        } else {
            let bind = local_address("CLOUD_CONFIG_LISTEN", "127.0.0.1:8090")?;
            let token = env::var_os("CLOUD_CONFIG_TOKEN_FILE").map(PathBuf::from);
            let mut config = config::Config::load(config_path.as_deref())?;
            let plugins = config.take_extensions();
            let instance_keys = config.instance_keyring()?;
            let viewer = config.database_viewer.take().map(Arc::new);
            let delete_grace = config.instance_delete_grace()?;
            let operator = config
                .operator_identity
                .map(|profile| {
                    server::identity::OperatorIdentity::new(
                        profile,
                        Arc::new(spitzli_memory_cache::MemoryCache::default()),
                    )
                })
                .transpose()?;
            if command.as_deref() == Some("operator-iam-init") {
                return server::transport::operator_iam::initialize(
                    operator
                        .as_ref()
                        .ok_or_else(|| anyhow::anyhow!("operator identity missing"))?,
                    settings.as_ref(),
                )
                .await;
            }
            // A misconfigured restart must not turn a migrated Core back into
            // allowlist or shared-token mode. The check is mandatory in both modes.
            if operator.as_ref().and_then(|op| op.iam_scope()).is_none() {
                anyhow::ensure!(
                    settings.read_operator_iam().await?.is_none(),
                    "operator IAM is initialized; restore the pinned IAM configuration"
                );
            }
            if let Some(operator) = &operator {
                // Offboarding: staff removed from the allowlist lose open viewer grants now.
                let (issuer, mut subjects) = operator.allowlist();
                if operator.iam_scope().is_some() {
                    subjects =
                        server::transport::operator_iam::viewers(operator, settings.as_ref())
                            .await?;
                }
                let mut correlation = [0; 16];
                getrandom::fill(&mut correlation)
                    .map_err(|_| anyhow::anyhow!("viewer audit ID unavailable"))?;
                let revoked = settings
                    .operator_revoke_unlisted_viewer_grants(
                        issuer,
                        &subjects,
                        &hex::encode(correlation),
                    )
                    .await?;
                if revoked > 0 {
                    tracing::warn!(revoked, "viewer grants of removed staff revoked");
                }
            }
            let identities = identity_plugins::Registry::open(
                &config.identity_plugins,
                config.identity_provider.operator_plugins(),
            )
            .await?;
            let organization_connector =
                identities.organizations(&config.identity_provider).await?;
            let administration = identities.administration(&config.identity_provider)?;
            #[cfg(feature = "zitadel")]
            anyhow::ensure!(
                administration.is_none() || config.identity_management.is_none(),
                "configure only one identity settings provider"
            );
            #[cfg(feature = "zitadel")]
            let administration = config
                .identity_management
                .map(identity_plugins::embedded_management)
                .transpose()?
                .or(administration);
            // Also without an identity connector: expiry erases contact data.
            let invitations = tokio::spawn(
                server::transport::identity_organizations::sweep_customer_invitations(
                    settings.clone(),
                    organization_connector.clone(),
                    env::var("CLOUD_INVITATION_EXPIRY_SECONDS")
                        .ok()
                        .and_then(|value| value.parse().ok())
                        .unwrap_or(600),
                ),
            );
            let api = server::transport::installation_config::operator_router(
                settings.clone(),
                token.as_deref(),
                operator,
                plugins,
                config.saas_catalog,
                administration,
                organization_connector,
            )?
            .layer(axum::Extension(delete_grace))
            .layer(axum::Extension(instance_keys))
            .layer(axum::Extension(viewer))
            .layer(axum::Extension(operator_reveal_store().await?));
            let gateway = server::transport::billing::Gateway::from_env()?;
            let billing_refresh = gateway
                .clone()
                .map(|g| tokio::spawn(server::transport::billing::refresh(g, settings.clone())));
            let api = match gateway {
                Some(gateway) => api.layer(axum::Extension(gateway)),
                None => api,
            };
            let api = api.merge(server::transport::protocol::router());
            let shutdown = process_shutdown()?;
            let listener = tokio::net::TcpListener::bind(bind).await?;
            let sync = config_path.map(|path| tokio::spawn(sync_config_file(settings, path)));
            let api = api.layer(middleware::from_fn(catch_panic_http));
            let outcome = axum::serve(listener, api)
                .with_graceful_shutdown(async {
                    let _ = shutdown.await;
                })
                .await;
            if let Some(sync) = sync {
                sync.abort();
            }
            if let Some(task) = billing_refresh {
                task.abort();
            }
            invitations.abort();
            outcome?;
        }
        return Ok(());
    }
    if matches!(
        command.as_deref(),
        Some("register-file-area" | "register-file-area-for")
    ) {
        use spitzli_postgres::file_areas::register_area;
        use spitzli_storage::file_areas::{FileAreaRegistration, FileAreaTarget};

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
        let issuer = config::Config::load(config_path.as_deref())?.required_identity_issuer()?;
        let project = PostgresStore::open_admin(&env::var("CLOUD_ADMIN_DSN")?)
            .await?
            .bootstrap_project(&issuer, subject, quota.parse()?)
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
        let issuer = config::Config::load(config_path.as_deref())?.required_identity_issuer()?;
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
    if command.as_deref() == Some("saas-plan") {
        anyhow::ensure!(
            args.next().is_none(),
            "usage: server --config PATH saas-plan"
        );
        let plan = config
            .saas_plan
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("configure saas"))?;
        println!(
            "{}",
            serde_json::json!({"pin":plan.spec.pin(),"plan":plan.spec})
        );
        return Ok(());
    }
    if command.as_deref() == Some("saas-worker") {
        let once = match args.next().as_deref() {
            None => false,
            Some("--once") if args.next().is_none() => true,
            _ => anyhow::bail!("usage: server --config PATH saas-worker [--once]"),
        };
        return saas::run(config, once).await;
    }
    if command.as_deref() == Some("instances-worker") {
        let once = match args.next().as_deref() {
            None => false,
            Some("--once") if args.next().is_none() => true,
            _ => anyhow::bail!("usage: server --config PATH instances-worker [--once]"),
        };
        return instance_worker::run(config, once).await;
    }
    if command.as_deref() == Some("check-config") {
        let secrets = match args.next().as_deref() {
            None => false,
            Some("--runtime-secrets") if args.next().is_none() => true,
            _ => anyhow::bail!("usage: server --config PATH check-config [--runtime-secrets]"),
        };
        config.worker_concurrency()?;
        config.identity_issuer()?;
        ConfiguredExtension::load_all(config.take_extensions())?;
        if secrets {
            config.validate_runtime_secrets()?;
        }
        return Ok(());
    }
    if command.as_deref() == Some("file-cleanup-worker") {
        anyhow::ensure!(
            args.next().is_none(),
            "usage: server --config PATH file-cleanup-worker"
        );
        #[cfg(not(feature = "file-storage"))]
        anyhow::bail!("file-cleanup-worker requires the file-storage feature");
        #[cfg(feature = "file-storage")]
        {
            let secrets = config
                .file_secret_dir
                .take()
                .ok_or_else(|| anyhow::anyhow!("file-cleanup-worker requires file_secret_dir"))?;
            let store =
                spitzli_postgres::PostgresFileCleanup::open(&env::var("CLOUD_WORKER_DSN")?).await?;
            let signal = process_shutdown()?;
            let (stop, receiver) = watch::channel(());
            return drain_worker(
                "file cleanup",
                signal,
                stop,
                server::transport::file_objects::run_cleanup(store, secrets, receiver),
                Duration::from_secs(27),
            )
            .await;
        }
    }
    #[cfg(feature = "app-domains")]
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
        anyhow::ensure!(
            domains.mode == spitzli_app_domains::Mode::Routing,
            "domain-route-worker requires app_domains routing mode"
        );
        let provider = configured_provider().await?.map(Arc::from);
        let domains =
            spitzli_app_domains::Plugin::bind(domains, &instance, provider.as_ref()).await?;
        let store = spitzli_postgres::domain_routes::PostgresDomainRoutes::open(&env::var(
            "CLOUD_WORKER_DSN",
        )?)
        .await?;
        let (stop, receiver) = watch::channel(());
        return drain_worker(
            "domain routes",
            signal,
            stop,
            domains.run(store, receiver),
            Duration::from_secs(12),
        )
        .await;
    }
    #[cfg(not(feature = "app-domains"))]
    anyhow::ensure!(
        command.as_deref() != Some("domain-route-worker"),
        "this build excludes app-domains"
    );
    if command.as_deref() == Some("plugin-event-dispatcher") {
        anyhow::ensure!(
            args.next().is_none(),
            "usage: server --config PATH plugin-event-dispatcher"
        );
        let signal = process_shutdown()?;
        let store = spitzli_postgres::plugin_deliveries::PluginDeliveries::open(&env::var(
            "CLOUD_EVENT_DISPATCHER_DSN",
        )?)
        .await?;
        let (stop, receiver) = watch::channel(());
        return drain_worker(
            "plugin event dispatcher",
            signal,
            stop,
            event_dispatch::run(std::mem::take(&mut config.event_consumers), store, receiver),
            Duration::from_secs(14),
        )
        .await;
    }
    if command.as_deref() == Some("plugin-event-relay") {
        anyhow::ensure!(
            args.next().is_none(),
            "usage: server --config PATH plugin-event-relay"
        );
        let queue = config.durable_event_queue()?;
        let dsn = env::var("CLOUD_EVENT_RELAY_DSN")?;
        let relay = spitzli_postgres::plugin_events::PostgresPluginEvents::open(&dsn).await?;
        let broker: Box<dyn provider::queue::Queue> = match queue {
            config::EventQueue::Database {} => {
                Box::new(spitzli_postgres::plugin_queue::PostgresQueue::open(&dsn).await?)
            }
            #[cfg(feature = "rabbitmq")]
            config::EventQueue::Rabbitmq(settings) => {
                Box::new(rabbitmq_queue_provider::RabbitMq::open(settings)?)
            }
            config::EventQueue::Memory { .. } => {
                unreachable!("durable_event_queue validated the backend")
            }
        };
        let signal = process_shutdown()?;
        let (stop, receiver) = watch::channel(());
        return drain_worker(
            "plugin event relay",
            signal,
            stop,
            server::application::plugin_events::run(relay, broker, receiver),
            Duration::from_secs(14),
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
    if command.as_deref() == Some("plugin-database") {
        let input: Vec<_> = args.collect();
        let input: Vec<_> = input.iter().map(String::as_str).collect();
        let settings = config
            .plugin_database
            .take()
            .ok_or_else(|| anyhow::anyhow!("configure plugin_database"))?;
        match input.as_slice() {
            ["provision", installation] | ["provision", installation, "--jobs"] => {
                let jobs = input.len() == 3
                    || settings
                        .installations
                        .get(*installation)
                        .is_some_and(|entry| entry.jobs);
                let database =
                    spitzli_postgres::plugin_database::provision(&settings, installation, jobs)
                        .await?;
                println!("{}", serde_json::to_string(&database)?);
            }
            ["sync"] => {
                let mut installations: std::collections::BTreeMap<String, bool> = settings
                    .installations
                    .iter()
                    .map(|(name, entry)| (name.clone(), entry.jobs))
                    .collect();
                for extension in ConfiguredExtension::load_all(config.take_extensions())? {
                    *installations
                        .entry(extension.namespace().to_owned())
                        .or_default() |= extension.database_jobs();
                }
                for name in config.identity_plugins.keys() {
                    installations
                        .entry(format!("spitzli.provider.identity.{name}"))
                        .or_default();
                }
                let mut databases = Vec::new();
                for (installation, jobs) in installations {
                    databases.push(
                        spitzli_postgres::plugin_database::provision(
                            &settings,
                            &installation,
                            jobs,
                        )
                        .await?,
                    );
                }
                println!("{}", serde_json::to_string(&databases)?);
            }
            _ => anyhow::bail!(
                "usage: server --config PATH plugin-database sync | provision INSTALLATION [--jobs]"
            ),
        }
        return Ok(());
    }

    if command.as_deref() == Some("extension") {
        let extensions = ConfiguredExtension::load_all(config.take_extensions())?;
        let selection =
            if args.next_if(|argument| argument == "--namespace").is_some() {
                Some(args.next().ok_or_else(|| {
                    anyhow::anyhow!("--namespace requires an extension namespace")
                })?)
            } else {
                None
            };
        let extension = match selection {
            Some(namespace) => extensions
                .into_iter()
                .find(|extension| extension.namespace() == namespace)
                .ok_or_else(|| anyhow::anyhow!("extension namespace is not configured"))?,
            None => {
                let [extension]: [ConfiguredExtension; 1] =
                    extensions.try_into().map_err(|_| {
                        anyhow::anyhow!("configure one extension or select --namespace NAMESPACE")
                    })?;
                extension
            }
        };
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
            [verb @ ("enable-iam" | "disable-iam"), project] => ExtensionChange::ProjectIam {
                project: Project::parse(Some(ProjectId {
                    value: (*project).to_owned(),
                }))?,
                enabled: *verb == "enable-iam",
            },
            [verb @ ("grant" | "revoke"), project, subject] => {
                issuer = config.required_identity_issuer()?;
                ExtensionChange::Grant {
                    project: Project::parse(Some(ProjectId {
                        value: (*project).to_owned(),
                    }))?,
                    identity: IdentityBinding::new(&issuer, subject)?,
                    enabled: *verb == "grant",
                }
            }
            _ => anyhow::bail!(
                "usage: server --config PATH extension [--namespace NAMESPACE] install|add-provider INSTANCE|enable-provider [INSTANCE]|drain-provider [INSTANCE]|disable-provider [INSTANCE]|remove-provider INSTANCE|upgrade OLD_MANIFEST OLD_DESCRIPTOR|retire-version|restore-version|enable-iam PROJECT|disable-iam PROJECT|grant PROJECT SUBJECT|revoke PROJECT SUBJECT"
            ),
        };
        let installing = matches!(&change, ExtensionChange::Install(_));
        let enabling = matches!(&change, ExtensionChange::Provider(_, ProviderState::Active));
        anyhow::ensure!(
            !(installing || enabling)
                || !extension.database_jobs()
                || config.plugin_database.is_some(),
            "extension database_jobs requires plugin_database"
        );
        let admin = PostgresStore::open_admin(&env::var("CLOUD_ADMIN_DSN")?).await?;
        let provision = async |settings: &spitzli_postgres::plugin_database::Settings| {
            let jobs = extension.database_jobs()
                || settings
                    .installations
                    .get(extension.namespace())
                    .is_some_and(|entry| entry.jobs);
            spitzli_postgres::plugin_database::provision(settings, extension.namespace(), jobs)
                .await
        };
        // An installation with incomplete provisioning remains disabled until
        // the operator can reconcile its schema and runtime credential.
        if enabling && let Some(settings) = &config.plugin_database {
            provision(settings).await?;
        }
        // Install registers a provider in the disabled state. A failed
        // provisioning step can be retried with the same approved manifest.
        admin.change_extension(extension.binding(), change).await?;
        if installing && let Some(settings) = &config.plugin_database {
            let database = provision(settings).await?;
            println!("{}", serde_json::to_string(&database)?);
        }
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
    let cache = config.cache()?;
    let identities = identity_plugins::Registry::open(
        &config.identity_plugins,
        config.identity_provider.login.as_deref(),
    )
    .await?;
    identities.check_login(&config.identity_provider)?;
    let issuer = config.identity_issuer()?;
    let identity = match issuer {
        Some(issuer) => Some(
            Identity::new_with_accounts(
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
            )?
            .with_api_clients(
                std::mem::take(&mut config.api_clients),
                config.operator_identity.as_ref(),
            )?
            .with_onboarding(
                config.organization_onboarding_identity.take(),
                config.operator_identity.as_ref(),
            )?,
        ),
        None => {
            anyhow::ensure!(
                config.api_clients.is_empty(),
                "api_clients requires an identity issuer"
            );
            None
        }
    };
    anyhow::ensure!(
        config.accounts.is_none(),
        "accounts requires a configured identity issuer"
    );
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
    let store: Arc<dyn CoreStore> = Arc::new(
        PostgresStore::open(&dsn, offering)
            .await?
            .with_pool_size(database_pool_size()?)
            .with_organization_only(config.organization_only)
            .await?
            .with_replica_limit(max_replicas)
            .with_private_http(private_http.then(|| instance.clone()))
            .with_build_sources(build_sources)
            .with_instance_reveal(reveal_store().await?),
    );
    let identity = identity
        .map(|identity| identity.with_admission(store.clone()))
        .transpose()?;
    if stdio {
        let identity = identity
            .ok_or_else(|| anyhow::anyhow!("mcp-stdio requires a configured identity issuer"))?;
        let extensions = connect_extensions(&mut config, &store)?;
        return mcp::stdio_session(
            Api::new(store),
            identity,
            &env::var("CLOUD_MCP_TOKEN")?,
            extensions,
        )
        .await;
    }

    let rest_enabled = env::var("CLOUD_REST_DISABLED").as_deref() != Ok("1");
    let grpc_enabled = env::var("CLOUD_GRPC_DISABLED").as_deref() != Ok("1");
    let onboarding_secret = config.onboarding_secret()?;
    let instance_delete_grace = config.instance_delete_grace()?;
    anyhow::ensure!(
        onboarding_secret.is_none() || (rest_enabled && identity.is_some()),
        "organization onboarding requires a REST listener and identity issuer"
    );

    anyhow::ensure!(
        !config.workload_exchange || identity.as_ref().is_some_and(Identity::accounts_enabled),
        "workload exchange requires account identity"
    );
    #[cfg(feature = "app-domains")]
    let app_domains = if rest_enabled && identity.is_some() {
        match config.app_domains.take() {
            Some(settings) => Some(
                spitzli_app_domains::Plugin::bind(settings, &instance, provider.as_ref()).await?,
            ),
            None => None,
        }
    } else {
        None
    };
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
            get(|State(store): State<Arc<dyn CoreStore>>| async move {
                store
                    .healthy()
                    .await
                    .map(|()| "ok")
                    .map_err(http::HttpError::from)
            }),
        )
        .with_state(store.clone());
    let mut rpc_router = None;
    let mut viewer_internal = None;
    let instance_keys = config.instance_keyring()?;
    let socket_connections = Arc::new(tokio::sync::Semaphore::new(SOCKET_CAPACITY as usize));
    if let Some(identity) = identity {
        let origin = env::var("CLOUD_PUBLIC_ORIGIN").unwrap_or_else(|_| format!("http://{listen}"));
        let url = reqwest::Url::parse(&origin)?;
        anyhow::ensure!(
            url.origin().ascii_serialization() == origin,
            "CLOUD_PUBLIC_ORIGIN must be the exact public origin"
        );
        let authority = url[url::Position::BeforeHost..url::Position::AfterPort].to_owned();
        let extensions = connect_extensions(&mut config, &store)?;
        let api = Api::new(store.clone());
        if let Some(delegations) = config.mcp_delegations {
            anyhow::ensure!(rest_enabled, "MCP delegations require the account REST API");
            router = router.merge(
                mcp_delegations::router(store.clone(), identity.clone(), delegations).await?,
            );
        }
        if rest_enabled {
            if let Some(secret) = onboarding_secret {
                router = router.merge(server::transport::organization_onboarding::router(
                    store.clone(),
                    identity.clone(),
                    secret,
                    config.saas_plan.as_ref().map(|plan| plan.spec.pin()),
                ));
            }
            if identity.accounts_enabled() && config.organization_only {
                router = router.merge(server::transport::organization_onboarding::customer_router(
                    store.clone(),
                    identity.clone(),
                    config.saas_plan.as_ref().map(|plan| plan.spec.pin()),
                ));
            }
            if identity.accounts_enabled() {
                router = router
                    .merge(
                        accounts::router(store.clone(), identity.clone(), config.organization_only)
                            .layer(axum::Extension(workload_exchange::Availability(
                                config.workload_exchange,
                            ))),
                    )
                    .merge(file_areas::router(store.clone(), identity.clone()));
                if let Some(keyring) = instance_keys.clone() {
                    router = router.merge(server::transport::instances::router(
                        store.clone(),
                        identity.clone(),
                        keyring,
                        instance_delete_grace,
                    ));
                }
                if let Some(viewer) = &config.database_viewer {
                    router = router.merge(server::transport::viewer::customer_router(
                        store.clone(),
                        identity.clone(),
                        Arc::new(viewer.clone()),
                    ));
                }
                #[cfg(feature = "file-storage")]
                if let Some(secrets) = config.file_secret_dir.take() {
                    router = router.merge(server::transport::file_objects::router(
                        store.clone(),
                        identity.clone(),
                        secrets,
                    )?);
                }
            }
            if let Some(token_file) = config
                .database_viewer
                .as_ref()
                .and_then(|viewer| viewer.token_file.as_deref())
            {
                // Never on the public listener: loopback only, behind the plugin.
                viewer_internal = Some(server::transport::viewer::internal_router(
                    store.clone(),
                    token_file,
                )?);
            }
            if config.workload_exchange {
                router = router.merge(workload_exchange::router(
                    store.clone(),
                    Arc::new(spitzli_memory_cache::MemoryCache::default()),
                )?);
            }
            #[cfg(feature = "app-domains")]
            if let Some(domains) = app_domains {
                router = router.merge(server::transport::app_domains::router(
                    store.clone(),
                    identity.clone(),
                    domains.reservations,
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
            for extension in extensions.iter() {
                router = router.merge(extension.clone().rest_router(identity.clone()));
            }
            router = router.merge(extension::project_tools_router(
                extensions.clone(),
                identity.clone(),
            ));
        }
        let account_rpc = identity.accounts_enabled().then(|| {
            server::transport::iam_rpc::router(
                store.clone(),
                identity.clone(),
                config.workload_exchange,
            )
        });
        router = router
            .merge(socket::router(
                store,
                identity.clone(),
                origin.clone(),
                extensions.clone(),
                logs,
                receiver.clone(),
                socket_connections.clone(),
            ))
            .merge(mcp::router(
                api.clone(),
                identity.clone(),
                origin,
                authority,
                extensions.clone(),
            )?);
        let mut routes = connect::router(api, identity.clone(), receiver.clone());
        if let Some(account_rpc) = account_rpc {
            routes = routes.merge(account_rpc);
        }
        for extension in extensions.iter() {
            routes = routes.merge(extension.clone().rpc_router(identity.clone()));
        }
        rpc_router = Some(
            routes
                .fallback(rpc::unknown_procedure)
                .layer(middleware::from_fn_with_state(
                    rpc::Admission {
                        slots: Arc::new(tokio::sync::Semaphore::new(64)),
                        grpc_enabled,
                    },
                    rpc::admit,
                ))
                .merge(server::transport::protocol::router()),
        );
    }
    // Ordinary HTTP handlers keep their timeout and admission policy. RPCs
    // use connect-rust limits and emit errors in the caller's protocol.
    let mut router = router.layer(middleware::from_fn_with_state(
        Arc::new(tokio::sync::Semaphore::new(64)),
        admit_http,
    ));
    let dedicated_rpc = if let Some(routes) = rpc_router {
        router = router.merge(routes.clone());
        if grpc_enabled {
            let address = local_address("CLOUD_GRPC_LISTEN", "127.0.0.1:8081")?;
            (address != listen).then_some((address, routes))
        } else {
            None
        }
    } else {
        None
    };
    if let Some(url) = config.source_offer_url {
        router = router.route(
            "/source",
            get(move || async move { axum::response::Redirect::temporary(url.as_str()) }),
        );
    }
    let rpc_stop = receiver.clone();
    let grpc = async move {
        if let Some((address, routes)) = dedicated_rpc {
            serve_http(address, routes, rpc_stop).await?;
        }
        Ok::<(), anyhow::Error>(())
    };
    // The viewer plugin's redeem and admit calls (ADR 0010) get their own
    // loopback listener and a small concurrency limit.
    let viewer_listen = viewer_internal
        .as_ref()
        .map(|_| local_address("CLOUD_VIEWER_LISTEN", "127.0.0.1:8083"))
        .transpose()?;
    let viewer_stop = receiver.clone();
    let viewer = async move {
        if let (Some(address), Some(routes)) = (viewer_listen, viewer_internal) {
            let routes = routes.layer(middleware::from_fn_with_state(
                Arc::new(tokio::sync::Semaphore::new(16)),
                admit_http,
            ));
            serve_http(address, routes, viewer_stop).await?;
        }
        Ok::<(), anyhow::Error>(())
    };
    let http = async {
        serve_http(listen, router, receiver)
            .await
            .map_err(anyhow::Error::from)
    };
    let serving = async {
        tokio::try_join!(http, grpc, viewer)?;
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

fn http_builder() -> hyper_util::server::conn::auto::Builder<hyper_util::rt::TokioExecutor> {
    use hyper_util::rt::{TokioExecutor, TokioTimer};

    let mut builder = hyper_util::server::conn::auto::Builder::new(TokioExecutor::new());
    // Hyper panics on every HTTP/1 connection if a timeout is set without a timer.
    builder
        .http1()
        .timer(TokioTimer::new())
        .header_read_timeout(HTTP_HEADER_READ_TIMEOUT)
        .max_buf_size(HTTP_MAX_HEADER_BYTES);
    builder
}

async fn serve_http(
    address: SocketAddr,
    router: Router,
    mut stop: watch::Receiver<()>,
) -> std::io::Result<()> {
    use hyper_util::{
        rt::TokioIo, server::graceful::GracefulShutdown, service::TowerToHyperService,
    };
    use tower::ServiceExt as _;

    let listener = tokio::net::TcpListener::bind(address).await?;
    let limiter = Arc::new(server::security::DistributedRateLimiter::local(
        RATE_LIMIT_MAX_REQUESTS,
        RATE_LIMIT_WINDOW,
        RATE_LIMIT_MAX_KEYS,
    ));
    let router = router
        .layer(middleware::from_fn_with_state(limiter, rate_limit_http))
        .layer(middleware::from_fn(catch_panic_http));
    let builder = http_builder();
    let graceful = GracefulShutdown::new();

    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (stream, peer) = accepted?;
                let _ = stream.set_nodelay(true);
                let service = TowerToHyperService::new(
                    router.clone().map_request(move |mut req: hyper::Request<hyper::body::Incoming>| {
                        req.extensions_mut().insert(axum::extract::ConnectInfo(peer));
                        req.map(axum::body::Body::new)
                    }),
                );
                let conn = builder.serve_connection_with_upgrades(TokioIo::new(stream), service);
                let fut = graceful.watch(conn.into_owned());
                tokio::spawn(async move {
                    let _ = fut.await;
                });
            }
            _ = wait_for_shutdown(stop.clone()) => {
                break;
            }
        }
    }

    let _ = &mut stop;
    graceful.shutdown().await;
    Ok(())
}

async fn rate_limit_http(
    State(limiter): State<Arc<server::security::DistributedRateLimiter>>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Response {
    let client_ip = server::security::extract_client_ip(peer, request.headers());
    match limiter.check(&client_ip.to_string()).await {
        server::security::RateLimitDecision::Allowed => next.run(request).await,
        server::security::RateLimitDecision::Limited => {
            axum::http::StatusCode::TOO_MANY_REQUESTS.into_response()
        }
        server::security::RateLimitDecision::Unavailable => {
            axum::http::StatusCode::SERVICE_UNAVAILABLE.into_response()
        }
    }
}

async fn catch_panic_http(request: Request, next: Next) -> Response {
    use futures_util::FutureExt as _;

    match std::panic::AssertUnwindSafe(next.run(request))
        .catch_unwind()
        .await
    {
        Ok(response) => response,
        Err(_) => {
            tracing::error!("HTTP handler panicked");
            axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn admit_http(
    State(capacity): State<Arc<tokio::sync::Semaphore>>,
    request: Request,
    next: Next,
) -> Response {
    let unavailable =
        || http::HttpError::from(wire::cloud::FailureCode::Unavailable).into_response();
    let Ok(_permit) = capacity.try_acquire() else {
        return unavailable();
    };
    tokio::time::timeout(Duration::from_secs(8), next.run(request))
        .await
        .unwrap_or_else(|_| axum::http::StatusCode::REQUEST_TIMEOUT.into_response())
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
    if let Some(path) = env::var_os("CLOUD_EMBEDDED_KUBERNETES_CONFIG") {
        anyhow::ensure!(
            endpoint.is_none() && fixture.is_none(),
            "choose one hosting provider per Core process"
        );
        #[cfg(feature = "kubernetes")]
        {
            if rustls::crypto::CryptoProvider::get_default().is_none() {
                let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
            }
            return Ok(Some(Box::new(
                kubernetes_provider::Kubernetes::open(std::path::Path::new(&path)).await?,
            )));
        }
        #[cfg(not(feature = "kubernetes"))]
        {
            drop(path);
            anyhow::bail!("this build excludes embedded Kubernetes");
        }
    }
    match (endpoint, fixture) {
        (Some(_), Some(_)) => anyhow::bail!("choose one provider for this installation"),
        (Some(endpoint), None) => Ok(Some(Box::new(Remote::new(
            endpoint,
            &env::var("PROVIDER_TOKEN")?,
        )?))),
        #[cfg(feature = "fixture")]
        (None, Some(dsn)) => Ok(Some(Box::new(
            spitzli_fixture_provider::Fixture::open(&dsn).await?,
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

/// Primary business pool only. Budget separate read pools and one primary
/// connection per active Maylily generator across all processes.
fn database_pool_size() -> anyhow::Result<usize> {
    let Ok(raw) = env::var("CLOUD_DB_POOL_SIZE") else {
        return Ok(spitzli_postgres::DEFAULT_POOL_SIZE);
    };
    raw.parse()
        .ok()
        .filter(|size| (1..=64).contains(size))
        .ok_or_else(|| anyhow::anyhow!("CLOUD_DB_POOL_SIZE must be 1–64"))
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

async fn sync_config_file(settings: Arc<dyn InstallationStore>, path: PathBuf) {
    use spitzli_storage::installation_config::SaveError;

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
        let Ok((fields, seed)) = config::managed_seed(&path, &bytes) else {
            tracing::warn!("managed configuration seed is invalid");
            last_seen = Some(bytes);
            continue;
        };
        let mut correlation = [0; 16];
        if getrandom::fill(&mut correlation).is_err() {
            continue;
        }
        let request_id = hex::encode(correlation);
        match settings.import(fields, seed, &request_id).await {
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

/// Customer secret reveal runs under its own `spitzli_reveal` login
/// (CLOUD_REVEAL_DSN), used only by `api`. Without it, reveal routes answer 503.
async fn reveal_store() -> anyhow::Result<Option<Arc<spitzli_postgres::InstanceReveal>>> {
    match env::var("CLOUD_REVEAL_DSN") {
        Ok(dsn) => Ok(Some(Arc::new(
            spitzli_postgres::InstanceReveal::open(&dsn).await?,
        ))),
        Err(_) => Ok(None),
    }
}

/// Operator break-glass reveal runs under its own `spitzli_operator_reveal`
/// login (CLOUD_OPERATOR_REVEAL_DSN), used only by `config-serve`. A login of
/// the customer reveal role is refused at startup. Without it, operator
/// reveals answer 503.
async fn operator_reveal_store()
-> anyhow::Result<Option<Arc<dyn server::storage::instances::OperatorSecretReveal>>> {
    match env::var("CLOUD_OPERATOR_REVEAL_DSN") {
        Ok(dsn) => Ok(Some(Arc::new(
            spitzli_postgres::OperatorInstanceReveal::open(&dsn).await?,
        ))),
        Err(_) => Ok(None),
    }
}

#[tokio::test]
async fn http1_header_deadline_serves_multiple_connections() -> anyhow::Result<()> {
    let addr = std::net::TcpListener::bind("127.0.0.1:0")?.local_addr()?;
    let (stop, receiver) = watch::channel(());
    let router = Router::new().route("/check", axum::routing::get(|| async { "ok" }));
    let server = tokio::spawn(serve_http(addr, router, receiver));
    let client = reqwest::Client::builder()
        .no_proxy()
        .http1_only()
        .pool_max_idle_per_host(0)
        .timeout(std::time::Duration::from_secs(3))
        .build()?;
    tokio::task::yield_now().await;
    for _ in 0..2 {
        let response = client.get(format!("http://{addr}/check")).send().await?;
        assert_eq!(response.text().await?, "ok");
    }
    stop.send(())?;
    tokio::time::timeout(std::time::Duration::from_secs(3), server).await???;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    #[tokio::test]
    async fn http1_connections_are_served_with_the_header_timeout() {
        let (mut client, server) = tokio::io::duplex(4096);
        let service = hyper_util::service::TowerToHyperService::new(
            Router::new().route("/", get(|| async { "ok" })),
        );
        let connection = tokio::spawn(async move {
            http_builder()
                .serve_connection_with_upgrades(hyper_util::rt::TokioIo::new(server), service)
                .await
                .is_ok()
        });
        client
            .write_all(b"GET / HTTP/1.1\r\nhost: core\r\nconnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).await.unwrap();
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(connection.await.unwrap());
    }
}
