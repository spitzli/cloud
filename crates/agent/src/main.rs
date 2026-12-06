use clap::{Parser, Subcommand};
use spitzli_agent::{config::AgentConfig, management::Daemon};
use std::path::PathBuf;

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;
#[derive(Parser)]
#[command(name = "spitzli-agent", about = "Webdock enrolled runtime executor")]
struct Arguments {
    #[arg(long)]
    config: PathBuf,
    #[command(subcommand)]
    action: Action,
}
#[derive(Subcommand)]
enum Action {
    Validate,
    Run,
}
fn main() -> std::process::ExitCode {
    let cores = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(cores)
        .max_blocking_threads(64)
        .thread_name("spitzli-agent")
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("{error}");
            return std::process::ExitCode::FAILURE;
        }
    };
    runtime.block_on(run())
}

async fn run() -> std::process::ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_target(false)
        .init();
    let args = Arguments::parse();
    let result = async {
        let config = AgentConfig::load(&args.config)?;
        match args.action {
            Action::Validate => spitzli_agent::management::validate_configuration(&config),
            Action::Run => {
                Daemon::open(config)
                    .await?
                    .run(async {
                        let _ = tokio::signal::ctrl_c().await;
                    })
                    .await
            }
        }
    }
    .await;
    match result {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            std::process::ExitCode::FAILURE
        }
    }
}
