use std::{future::Future, io, path::PathBuf, time::Duration};

use anyhow::{Context as _, ensure};
use clap::{CommandFactory as _, Parser, Subcommand, ValueEnum};
use spitzli_cloud_sdk::{Client, v1};
use tonic::Status;

mod addon;
mod auth;
mod auth_callback;
#[cfg(unix)]
mod dev;
mod iam;
mod output;
mod plugin;
mod protocol;
mod storage;
mod tui;

include!(concat!(env!("OUT_DIR"), "/commands.rs"));

#[derive(Parser)]
#[command(name = "spitzli", version, about = "Manage Spitzli Cloud")]
struct Cli {
    #[arg(long, global = true, env = "SPITZLI_ENDPOINT")]
    endpoint: Option<String>,
    #[arg(long, global = true, env = "SPITZLI_TOKEN_FILE")]
    token_file: Option<PathBuf>,
    /// Use a saved account for this command.
    #[arg(
        long,
        global = true,
        env = "SPITZLI_ACCOUNT",
        conflicts_with = "token_file"
    )]
    account: Option<String>,
    /// Project ID for this command. Defaults to the saved account's project.
    #[arg(long, global = true, env = "SPITZLI_PROJECT", value_parser = resource_id)]
    project: Option<String>,
    #[arg(long, global = true, env = "SPITZLI_SESSION_FILE")]
    session_file: Option<PathBuf>,
    #[arg(long, global = true, env = "SPITZLI_CA_FILE")]
    ca_file: Option<PathBuf>,
    #[arg(long, global = true, value_enum, default_value_t = Format::Text)]
    output: Format,
    /// Maximum time for a remote command, in seconds.
    #[arg(long, global = true, default_value_t = 120, env = "SPITZLI_TIMEOUT", value_parser = clap::value_parser!(u64).range(1..=3600))]
    timeout: u64,
    #[command(subcommand)]
    command: Commands,
}

#[derive(Clone, Copy, ValueEnum)]
enum Format {
    Text,
    Json,
}

#[derive(Subcommand)]
enum Commands {
    #[cfg(unix)]
    #[command(flatten)]
    Developer(dev::Commands),
    #[command(flatten)]
    Cloud(CloudCommands),
    /// Create an app from an image and optionally follow its deployment.
    Deploy {
        #[command(flatten)]
        app: CreateAppArgs,
        #[arg(long)]
        wait: bool,
    },
    #[command(subcommand)]
    Auth(AuthCommands),
    /// Sign in to Spitzli Cloud.
    Login(LoginArgs),
    /// Browse and switch saved accounts in an interactive terminal.
    Tui,
    #[command(subcommand)]
    Config(ConfigCommands),
    /// Discover and invoke private operator plugin actions with dedicated credentials.
    #[command(subcommand)]
    Addon(addon::Command),
    /// Call a release-pinned project read declared by an extension manifest.
    #[command(alias = "__extension-read")]
    ExtensionRead(plugin::Invocation),
    #[command(subcommand)]
    Dist(DistCommands),
    /// Manage files in a workspace file area with an account access token.
    #[command(subcommand)]
    Storage(storage::Command),
    /// Read, replace and test resource IAM policies with an account token.
    #[command(subcommand)]
    Iam(iam::Command),
    /// Print shell completions.
    Completions { shell: clap_complete::Shell },
}

#[derive(Subcommand)]
enum AuthCommands {
    /// Sign in with a browser.
    Login(LoginArgs),
    /// List saved accounts.
    List,
    /// Remove one saved local session.
    Logout { account_name: Option<String> },
}

#[derive(clap::Args, Default)]
struct LoginArgs {
    /// Account hint for the browser login.
    account_name: Option<String>,
    #[arg(long, requires = "client_id")]
    issuer: Option<String>,
    #[arg(long, requires = "issuer")]
    client_id: Option<String>,
    #[arg(long)]
    scope: Option<String>,
    #[arg(long)]
    resource: Option<String>,
    #[arg(long)]
    port: Option<u16>,
    #[arg(long, visible_alias = "no-launch-browser")]
    no_browser: bool,
    /// Open the CLI guide in the browser after the session is saved.
    #[arg(long)]
    open_guide: bool,
}

#[derive(Subcommand)]
enum ConfigCommands {
    /// Choose an account, project or workspace for subsequent commands.
    Set { property: Property, value: String },
    /// Remove a saved project or workspace default.
    Unset { property: Property },
    /// Show the selected account's project and workspace defaults.
    List,
}

#[derive(Clone, Copy, ValueEnum)]
enum Property {
    Account,
    Project,
    Workspace,
}

#[derive(Subcommand)]
enum DistCommands {
    /// Validate a spec and print the roles it selects.
    Plan { spec: PathBuf },
    /// Build a pinned distribution from a Spitzli Cloud checkout.
    Build {
        spec: PathBuf,
        directory: PathBuf,
        #[arg(long)]
        debug: bool,
    },
}

fn resource_id(value: &str) -> Result<String, &'static str> {
    if !value.starts_with('0')
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && value.parse::<i64>().is_ok_and(|id| id > 0)
    {
        Ok(value.into())
    } else {
        Err("expected a positive signed 64-bit decimal ID")
    }
}

struct Context {
    client: Client,
    project: v1::ProjectId,
    output: Format,
    deadline: tokio::time::Instant,
}

impl Context {
    fn request_timeout(&self) -> Duration {
        self.deadline
            .saturating_duration_since(tokio::time::Instant::now())
            .min(Duration::from_secs(30))
    }

    async fn unary<T>(
        &self,
        rpc: impl Future<Output = Result<tonic::Response<T>, Status>>,
    ) -> Result<tonic::Response<T>, Status> {
        tokio::time::timeout(self.request_timeout(), rpc)
            .await
            .map_err(|_| Status::deadline_exceeded("RPC timed out"))?
    }

    async fn check_hosted_api(&self) -> anyhow::Result<()> {
        // Check for the public Core method without attaching the stored bearer.
        // The official origin can still serve the legacy API during rollout.
        let timeout = self.request_timeout().min(Duration::from_secs(5));
        let mut probe = tonic::Request::new(v1::ListAppsRequest::default());
        probe.set_timeout(timeout);
        let result = tokio::time::timeout(timeout, self.client.apps().list_apps(probe)).await;
        ensure!(
            matches!(result, Ok(Err(ref status))
                if status.code() == tonic::Code::Unauthenticated
                    && spitzli_cloud_sdk::failure(status).is_some_and(|failure|
                        failure.code() == v1::FailureCode::Unauthenticated)),
            "Spitzli Core gRPC is not available at {}; try again when the hosted API is ready",
            auth::HOSTED_ENDPOINT
        );
        Ok(())
    }

    fn print(&self, value: &impl output::Human) -> anyhow::Result<()> {
        output::print(self.output, value)
    }

    async fn watch(&self, mut input: v1::ListEventsRequest) -> anyhow::Result<()> {
        loop {
            let time = self.request_timeout();
            ensure!(!time.is_zero(), "timed out waiting for operation");
            let outcome = tokio::time::timeout(time, async {
                let mut stream = self
                    .client
                    .operations()
                    .watch_events(self.client.request(input.clone(), time, None)?)
                    .await?
                    .into_inner();
                while let Some(event) = stream.message().await? {
                    ensure!(
                        event.cursor > input.after,
                        "Core sent a non-increasing operation cursor"
                    );
                    self.print(&event)?;
                    input.after = event.cursor;
                    if let Some(operation) = event.operation {
                        match operation.state() {
                            v1::OperationState::Succeeded => return Ok(Some(())),
                            v1::OperationState::Failed => anyhow::bail!("operation failed"),
                            v1::OperationState::OutcomeUnknown => {
                                anyhow::bail!("operation outcome is unknown")
                            }
                            _ => {}
                        }
                    }
                }
                Ok::<_, anyhow::Error>(None)
            })
            .await;
            match outcome {
                Ok(Ok(Some(()))) => return Ok(()),
                Ok(Err(error))
                    if !error.downcast_ref::<Status>().is_some_and(|status| {
                        matches!(
                            status.code(),
                            tonic::Code::Unavailable | tonic::Code::DeadlineExceeded
                        )
                    }) =>
                {
                    return Err(error);
                }
                Ok(Ok(None)) => {
                    // A resumed stream may already be past the terminal event.
                    let req = self.client.request(
                        v1::GetOperationRequest {
                            project: input.project.clone(),
                            operation: input.operation.clone(),
                        },
                        self.request_timeout(),
                        None,
                    )?;
                    let operation = self
                        .unary(self.client.operations().get_operation(req))
                        .await?
                        .into_inner();
                    match operation.state() {
                        v1::OperationState::Succeeded => return Ok(()),
                        v1::OperationState::Failed => anyhow::bail!("operation failed"),
                        v1::OperationState::OutcomeUnknown => {
                            anyhow::bail!("operation outcome is unknown")
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
            tokio::time::sleep(self.request_timeout().min(Duration::from_millis(250))).await;
        }
    }
}

fn dist(command: DistCommands) -> anyhow::Result<u8> {
    let output = std::process::Command::new("git")
        .args(["rev-parse", "--show-toplevel"])
        .output()?;
    ensure!(
        output.status.success(),
        "run dist commands from a Spitzli Cloud checkout"
    );
    let script = PathBuf::from(String::from_utf8(output.stdout)?.trim_end_matches(['\r', '\n']))
        .join("tools/distribution.ts");
    ensure!(
        script.is_file(),
        "this checkout is missing tools/distribution.ts"
    );
    let mut bun = std::process::Command::new("bun");
    bun.arg(script);
    match command {
        DistCommands::Plan { spec } => {
            bun.arg("plan").arg(spec);
        }
        DistCommands::Build {
            spec,
            directory,
            debug,
        } => {
            bun.arg("build").arg(spec).arg(directory);
            if debug {
                bun.arg("--debug");
            }
        }
    }
    Ok(bun
        .status()?
        .code()
        .and_then(|code| u8::try_from(code).ok())
        .unwrap_or(1))
}

async fn login(
    args: LoginArgs,
    session_file: Option<PathBuf>,
    endpoint: Option<String>,
    ca_file: Option<PathBuf>,
    account: Option<String>,
    format: Format,
) -> anyhow::Result<()> {
    let custom = args.issuer.is_some();
    ensure!(
        !custom || endpoint.is_some(),
        "set --endpoint for a custom issuer"
    );
    auth::login(auth::Login {
        path: auth::path(session_file)?,
        endpoint,
        issuer: args.issuer.unwrap_or_else(|| auth::HOSTED_ISSUER.into()),
        client_id: args.client_id.unwrap_or_else(|| auth::HOSTED_CLIENT.into()),
        scope: args.scope.unwrap_or_else(|| {
            if custom {
                "openid email profile"
            } else {
                auth::HOSTED_SCOPE
            }
            .into()
        }),
        resource: args.resource,
        port: args
            .port
            .unwrap_or(if custom { 0 } else { auth::HOSTED_PORT }),
        ca_file,
        no_browser: args.no_browser,
        open_guide: args.open_guide,
        format,
        login_hint: args.account_name.or(account),
    })
    .await
}

async fn run(cli: Cli) -> anyhow::Result<u8> {
    match cli.command {
        Commands::Completions { shell } => {
            clap_complete::generate(shell, &mut Cli::command(), "spitzli", &mut io::stdout());
            return Ok(0);
        }
        Commands::Dist(command) => return dist(command),
        Commands::Addon(command) => {
            let ca = cli.ca_file.map(std::fs::read).transpose()?;
            let result =
                tokio::time::timeout(Duration::from_secs(cli.timeout), command.run(ca.as_deref()))
                    .await
                    .context("addon timed out; check the operation before retrying")??;
            output::print(cli.output, &result)?;
            return Ok(0);
        }
        #[cfg(unix)]
        Commands::Developer(command) => return dev::run(command, cli.output),
        Commands::Config(command) => {
            let path = auth::path(cli.session_file)?;
            let account = cli.account.as_deref();
            match command {
                ConfigCommands::Set {
                    property: Property::Account,
                    value,
                } => {
                    auth::select(&path, &value)?;
                    if matches!(cli.output, Format::Text) {
                        output::notice(
                            cli.output,
                            crossterm::style::Color::Green,
                            "Active account:",
                            &value,
                        );
                    }
                }
                ConfigCommands::Set { property, value } => {
                    let id = resource_id(&value).map_err(anyhow::Error::msg)?;
                    auth::edit_selection(&path, account, |context| match property {
                        Property::Project => context.project = Some(id),
                        Property::Workspace => context.set_workspace(Some(id)),
                        Property::Account => unreachable!(),
                    })?;
                    if matches!(cli.output, Format::Text) {
                        let label = match property {
                            Property::Project => "Default project:",
                            Property::Workspace => "Default workspace:",
                            Property::Account => unreachable!(),
                        };
                        output::notice(cli.output, crossterm::style::Color::Green, label, &value);
                    }
                }
                ConfigCommands::Unset {
                    property: Property::Account,
                } => anyhow::bail!("use spitzli config set account to switch accounts"),
                ConfigCommands::Unset { property } => {
                    auth::edit_selection(&path, account, |context| match property {
                        Property::Project => context.project = None,
                        Property::Workspace => context.set_workspace(None),
                        Property::Account => unreachable!(),
                    })?;
                    if matches!(cli.output, Format::Text) {
                        let label = match property {
                            Property::Project => "Default project:",
                            Property::Workspace => "Default workspace:",
                            Property::Account => unreachable!(),
                        };
                        output::notice(cli.output, crossterm::style::Color::Green, label, "unset");
                    }
                }
                ConfigCommands::List => {
                    output::print(cli.output, &auth::selection(&path, account)?)?
                }
            }
            return Ok(0);
        }
        Commands::Auth(AuthCommands::List) => {
            output::print(cli.output, &auth::accounts(&auth::path(cli.session_file)?)?)?;
            return Ok(0);
        }
        Commands::Auth(AuthCommands::Logout { account_name }) => {
            let removed = auth::logout(
                &auth::path(cli.session_file)?,
                account_name.as_deref().or(cli.account.as_deref()),
            )?;
            if matches!(cli.output, Format::Text) {
                if let Some(account) = removed {
                    output::notice(
                        cli.output,
                        crossterm::style::Color::Green,
                        "Removed local session for",
                        &account,
                    );
                } else {
                    eprintln!("No active session to remove.");
                }
            }
            return Ok(0);
        }
        Commands::Auth(AuthCommands::Login(args)) | Commands::Login(args) => {
            login(
                args,
                cli.session_file,
                cli.endpoint,
                cli.ca_file,
                cli.account,
                cli.output,
            )
            .await?;
            return Ok(0);
        }
        Commands::Tui => {
            ensure!(
                matches!(cli.output, Format::Text),
                "use spitzli auth list --output json for machine-readable output"
            );
            let path = auth::path(cli.session_file)?;
            let mut environment = tui::Environment::from([
                ("SPITZLI_SESSION_FILE", path.as_os_str().to_owned()),
                ("SPITZLI_TIMEOUT", cli.timeout.to_string().into()),
            ]);
            for (key, value) in [
                ("SPITZLI_ENDPOINT", cli.endpoint.map(Into::into)),
                ("SPITZLI_ACCOUNT", cli.account.map(Into::into)),
                ("SPITZLI_PROJECT", cli.project.map(Into::into)),
                ("SPITZLI_CA_FILE", cli.ca_file.map(PathBuf::into_os_string)),
                (
                    "SPITZLI_TOKEN_FILE",
                    cli.token_file.map(PathBuf::into_os_string),
                ),
            ] {
                if let Some(value) = value {
                    environment.insert(key, value);
                }
            }
            tui::open(&path, &environment).await?;
            return Ok(0);
        }
        _ => {}
    }
    let (endpoint, token, selection) = if let Some(path) = cli.token_file {
        let endpoint = cli.endpoint.context("set --endpoint with --token-file")?;
        (
            endpoint,
            auth::read_token(&path)?,
            auth::Selection::default(),
        )
    } else {
        auth::load(
            &auth::path(cli.session_file)?,
            cli.endpoint.as_deref(),
            cli.account.as_deref(),
        )?
    };
    let ca = cli
        .ca_file
        .map(std::fs::read)
        .transpose()
        .context("read the configured API CA")?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(cli.timeout);
    if let Commands::Iam(command) = cli.command {
        tokio::time::timeout_at(
            deadline,
            command.run(&endpoint, &token, ca.as_deref(), cli.output),
        )
        .await
        .context("IAM command timed out")??;
        return Ok(0);
    }
    if let Commands::Storage(command) = cli.command {
        tokio::time::timeout_at(
            deadline,
            command.run(&endpoint, &token, ca.as_deref(), cli.output),
        )
        .await
        .context("storage command timed out")??;
        return Ok(0);
    }
    let project = cli
        .project
        .or(selection.project)
        .context("set a project with spitzli config set project PROJECT_ID or pass --project")?;
    let project = v1::ProjectId {
        value: resource_id(&project).map_err(anyhow::Error::msg)?,
    };
    let client =
        tokio::time::timeout_at(deadline, Client::connect(&endpoint, &token, ca.as_deref()))
            .await
            .context("connection timed out")??;
    let ctx = Context {
        client,
        project,
        output: cli.output,
        deadline,
    };
    if spitzli_cloud_sdk::origin(&endpoint)?.as_str() == auth::HOSTED_ENDPOINT {
        ctx.check_hosted_api().await?;
    }
    tokio::time::timeout_at(
        deadline,
        protocol::check(&protocol::client(ca.as_deref())?, &endpoint),
    )
    .await
    .context("API protocol check timed out")??;
    match cli.command {
        Commands::Cloud(command) => command.run(&ctx).await?,
        Commands::ExtensionRead(invocation) => invocation.run(&ctx).await?,
        Commands::Deploy { app, wait } => {
            let receipt = app.call(&ctx).await?;
            ctx.print(&receipt)?;
            if wait {
                ctx.watch(v1::ListEventsRequest {
                    project: Some(ctx.project.clone()),
                    operation: receipt.operation,
                    after: 0,
                })
                .await?;
            }
        }
        _ => unreachable!("offline commands return before connecting"),
    }
    Ok(0)
}

#[tokio::main]
async fn main() -> std::process::ExitCode {
    let cli = Cli::parse();
    let output = cli.output;
    match run(cli).await {
        Ok(code) => code.into(),
        Err(error) => {
            let status = error.downcast_ref::<Status>();
            let code = status.map(|value| format!("{:?}", value.code()));
            let failure = status.and_then(spitzli_cloud_sdk::failure);
            let request_id = status
                .and_then(|value| value.metadata().get("x-request-id"))
                .and_then(|value| value.to_str().ok());
            if matches!(output, Format::Json) {
                eprintln!(
                    "{}",
                    serde_json::json!({ "message": error.to_string(), "grpcCode": code,
                    "failure": failure, "requestId": request_id })
                );
            } else {
                let message = status
                    .map(|value| value.message().to_owned())
                    .unwrap_or_else(|| error.to_string());
                output::error(&message);
                if let Some(id) = request_id {
                    eprintln!("Request ID: {}", output::clean(id));
                }
            }
            std::process::ExitCode::FAILURE
        }
    }
}
