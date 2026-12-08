use std::net::SocketAddr;

use provider::Grpc;
use wire::private::{container_server::ContainerServer, workload_logs_server::WorkloadLogsServer};

mod docker;
mod engine;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let address: SocketAddr = std::env::var("PROVIDER_LISTEN")?.parse()?;
    anyhow::ensure!(address.ip().is_loopback(), "bind the provider to loopback");
    let provider = docker::Docker::open(
        &std::env::var("DOCKER_PROVIDER_DSN")?,
        &std::env::var("DOCKER_PROVIDER_SOCKET")?,
        std::env::var("DOCKER_PROVIDER_INSTANCE")?,
        std::env::var("DOCKER_IMAGE_REPOSITORY")?,
    )
    .await?;
    let token = std::env::var("PROVIDER_TOKEN")?;
    let grpc = Grpc::new(provider.clone(), &token)?;
    let logs = Grpc::new(provider.clone(), &token)?;
    let worker = provider.run();
    let server = tonic::transport::Server::builder()
        .add_service(ContainerServer::new(grpc).max_decoding_message_size(16_384))
        .add_service(WorkloadLogsServer::new(logs).max_decoding_message_size(4096))
        .serve(address);
    tokio::select! {
        () = worker => {},
        result = server => result?,
        result = tokio::signal::ctrl_c() => result?,
    }
    Ok(())
}
