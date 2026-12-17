use std::{env, fs, path::PathBuf};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rerun-if-changed=../../contracts/spitzli/cloud/v1/cloud.proto");
    println!("cargo:rerun-if-changed=../../contracts/spitzli/iam/v1/iam.proto");
    let output = PathBuf::from(env::var_os("OUT_DIR").ok_or("missing OUT_DIR")?);
    let descriptor = output.join("connect-cloud.bin");
    fs::write(&descriptor, wire::DESCRIPTORS)?;
    connectrpc_build::Config::new()
        .files(&["spitzli/cloud/v1/cloud.proto", "spitzli/iam/v1/iam.proto"])
        .descriptor_set(descriptor)
        .include_file("connect_cloud.rs")
        .emit_rerun_directives(false)
        .compile()?;
    Ok(())
}
