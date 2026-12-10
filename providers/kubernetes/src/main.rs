use std::{net::SocketAddr, path::Path};

use anyhow::Context as _;
use provider::Grpc;
use wire::hosting::{
    container_server::ContainerServer, domain_routes_server::DomainRoutesServer,
    workload_logs_server::WorkloadLogsServer,
};

use kubernetes_provider::Kubernetes;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    rustls::crypto::aws_lc_rs::default_provider()
        .install_default()
        .map_err(|_| anyhow::anyhow!("could not select the TLS crypto provider"))?;
    let address: SocketAddr = std::env::var("PROVIDER_LISTEN")?.parse()?;
    anyhow::ensure!(address.ip().is_loopback(), "bind the provider to loopback");
    let path = std::env::var("KUBE_PROVIDER_CONFIG")?;
    let provider = Kubernetes::open(Path::new(&path)).await?;
    let token = std::env::var("PROVIDER_TOKEN")?;
    let grpc = Grpc::new(provider.clone(), &token)?;
    let logs = Grpc::new(provider.clone(), &token)?;
    let routes = Grpc::new(provider, &token)?;
    tonic::transport::Server::builder()
        .add_service(ContainerServer::new(grpc).max_decoding_message_size(16_384))
        .add_service(WorkloadLogsServer::new(logs).max_decoding_message_size(4096))
        .add_service(DomainRoutesServer::new(routes).max_decoding_message_size(4096))
        .serve_with_shutdown(address, async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .context("Kubernetes provider listener")
}
