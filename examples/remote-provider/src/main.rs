use provider::Grpc;
use spitzli_fixture_provider::Fixture;
use wire::hosting::container_server::ContainerServer;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let address: std::net::SocketAddr = std::env::var("PROVIDER_LISTEN")?.parse()?;
    anyhow::ensure!(
        address.ip().is_loopback(),
        "bind the example to a loopback IP"
    );
    let fixture = Fixture::open(&std::env::var("FIXTURE_DSN")?).await?;
    let grpc = Grpc::new(fixture, &std::env::var("PROVIDER_TOKEN")?)?;
    tonic::transport::Server::builder()
        .add_service(ContainerServer::new(grpc).max_decoding_message_size(16_384))
        .serve(address)
        .await?;
    Ok(())
}
