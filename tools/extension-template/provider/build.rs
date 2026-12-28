use prost::Message as _;
use std::{env, fs, path::PathBuf, process::Command};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rerun-if-changed=../manifest.yml");
    println!("cargo:rerun-if-changed=../buf.yaml");
    println!("cargo:rerun-if-changed=../buf.lock");
    println!("cargo:rerun-if-changed=../proto");
    println!("cargo:rerun-if-env-changed=BUF");
    let manifest = fs::read_to_string("../manifest.yml")?;
    let namespace = manifest
        .lines()
        .find_map(|line| line.strip_prefix("namespace:"))
        .map(str::trim)
        .ok_or("manifest.yml has no namespace")?;
    let buf = env::var_os("BUF").unwrap_or_else(|| "buf".into());
    let output = Command::new(buf)
        .current_dir("..")
        .args(["build", "--as-file-descriptor-set", "-o", "-"])
        .output()
        .map_err(|error| format!("Buf CLI required for the provider build: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "Buf schema build failed: {}",
            String::from_utf8_lossy(&output.stderr)
        )
        .into());
    }
    let descriptor = prost_types::FileDescriptorSet::decode(output.stdout.as_slice())?;
    tonic_prost_build::configure()
        .extern_path(".spitzli.cloud.v1", "crate::cloud")
        .compile_fds(descriptor)?;
    let out = PathBuf::from(env::var("OUT_DIR")?);
    fs::rename(out.join(format!("{namespace}.rs")), out.join("contract.rs"))?;
    Ok(())
}
