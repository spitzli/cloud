use spitzli_hetzner::{CatalogRequest, VirtualMachinesClient};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let origin = std::env::args().nth(1).expect("local gRPC address");
    let port: u16 = origin
        .strip_prefix("http://127.0.0.1:")
        .expect("loopback only")
        .parse()?;
    let mut vm = VirtualMachinesClient::connect(format!("http://127.0.0.1:{port}")).await?;
    let catalog = vm.list_profiles(CatalogRequest {}).await?.into_inner();
    assert!(catalog.profiles.iter().any(|p| p.name == "small"));
    println!("Rust gRPC consumer verified");
    Ok(())
}
