use std::{env, fs, path::PathBuf};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let descriptor = PathBuf::from(env::var("OUT_DIR")?).join("cloud.bin");
    let mut prost = tonic_prost_build::Config::new();
    prost.protoc_executable(protoc_bin_vendored::protoc_bin_path()?);
    tonic_prost_build::configure()
        .build_server(false)
        .file_descriptor_set_path(&descriptor)
        .compile_with_config(
            prost,
            &[
                "schema/spitzli/cloud/v1/cloud.proto",
                "schema/spitzli/iam/v1/iam.proto",
            ],
            &["schema"],
        )?;
    pbjson_build::Builder::new()
        .register_descriptors(&fs::read(descriptor)?)?
        .build(&[".spitzli.cloud.v1", ".spitzli.iam.v1"])?;
    println!("cargo:rerun-if-changed=schema/spitzli/cloud/v1/cloud.proto");
    println!("cargo:rerun-if-changed=schema/spitzli/iam/v1/iam.proto");
    Ok(())
}
