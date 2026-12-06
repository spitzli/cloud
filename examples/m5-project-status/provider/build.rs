fn main() -> Result<(), Box<dyn std::error::Error>> {
    let proto = "../example/projectstatus/v1/project_status.proto";
    println!("cargo:rerun-if-changed={proto}");
    println!("cargo:rerun-if-changed=../../../contracts/spitzli/cloud/v1/cloud.proto");
    let mut prost = tonic_prost_build::Config::new();
    prost.protoc_executable(protoc_bin_vendored::protoc_bin_path()?);
    prost.extern_path(".spitzli.cloud.v1", "::wire::cloud");
    tonic_prost_build::configure().compile_with_config(
        prost,
        &[proto],
        &["..", "../../../contracts"],
    )?;
    Ok(())
}
