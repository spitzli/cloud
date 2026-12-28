// Bundle only the public development runtime. Never walk the whole checkout,
// the local organization cache, service configuration or developer lab data.
use flate2::{Compression, write::GzEncoder};
use std::{
    collections::BTreeSet,
    fs, io,
    path::{Path, PathBuf},
};
use tar::{Builder, Header};

fn collect(root: &Path, rel: &Path, out: &mut BTreeSet<PathBuf>) -> io::Result<()> {
    let path = root.join(rel);
    let meta = fs::symlink_metadata(&path)?;
    if meta.is_symlink() {
        return Err(io::Error::other(format!(
            "unexpected kit symlink: {}",
            rel.display()
        )));
    }
    if meta.is_file() {
        out.insert(rel.to_path_buf());
        return Ok(());
    }
    if !meta.is_dir() {
        return Err(io::Error::other("expected regular kit source"));
    }
    for item in fs::read_dir(path)? {
        let item = item?;
        let file = item.file_name();
        let name = file
            .to_str()
            .ok_or_else(|| io::Error::other("invalid kit filename"))?;
        if matches!(
            name,
            "target" | "node_modules" | ".git" | ".sandbox" | ".svelte-kit"
        ) || name.starts_with(".env")
            || name.starts_with("check-")
            || name.ends_with(".test.ts")
            || name.ends_with(".log")
            || name.ends_with(".key")
            || name.ends_with(".pem")
        {
            continue;
        }
        if name.contains(['\n', '\r']) {
            return Err(io::Error::other("invalid kit filename"));
        }
        collect(root, &rel.join(file), out)?;
    }
    Ok(())
}

pub fn build(destination: &Path) -> io::Result<()> {
    println!("cargo:rerun-if-env-changed=SPITZLI_STAGE_CLI_KIT");
    let source = Path::new("../..");
    let asset = Path::new("assets/plugin-kit.tar.gz");
    if !source.join("tools/cli-project.ts").is_file() {
        println!("cargo:rerun-if-changed={}", asset.display());
        fs::copy(asset, destination)?;
        return Ok(());
    }
    let mut files = BTreeSet::new();
    for dir in [
        "",
        "apps/ui",
        "apps/video",
        "apps/demo",
        "apps/console/shell",
        "apps/console/ui",
        "apps/plugin-workbench",
        "packages/client",
        "packages/plugin",
        "packages/sandbox",
        "packages/ui",
        "examples/ui-only-plugin",
    ] {
        files.insert(Path::new(dir).join("package.json"));
    }
    for name in [
        "LICENSE",
        "LICENSES/Apache-2.0.txt",
        "NOTICE",
        "bun.lock",
        "bunfig.toml",
        "tsconfig.json",
        "buf.yaml",
        "buf.registry.yaml",
        "apps/console/plugin-registry.ts",
        "apps/console/ui/tsconfig.json",
        "apps/console/ui/vite.lab.ts",
        "apps/console/ui/vite.config.ts",
        "apps/console/ui/src",
        "apps/plugin-workbench/build.ts",
        "apps/plugin-workbench/tsconfig.json",
        "apps/plugin-workbench/vite.config.ts",
        "apps/plugin-workbench/src",
        "packages/plugin/src",
        "packages/sandbox/src",
        "packages/ui/src",
        "packages/providers",
        "sdk/organization.json",
        "sdk/rust",
        "sdk/version.json",
        "contracts",
        "examples/ui-only-plugin/.gitignore",
        "examples/ui-only-plugin/plugin.test.ts",
        "examples/ui-only-plugin/isolated-page.ts",
        "examples/ui-only-plugin/build.ts",
        "examples/ui-only-plugin/plugin.json",
        "examples/ui-only-plugin/tsconfig.json",
        "examples/ui-only-plugin/vite.config.ts",
        "examples/ui-only-plugin/src",
        "tools/plugin-dev.ts",
        "tools/plugin-sdks.mjs",
        "tools/plugin-rust-sdks.mjs",
        "tools/plugin-validators.mjs",
        "tools/cli-project.ts",
        "tools/plugin-release",
        "tools/extension-template",
        "tools/plugin-dev",
        "tools/hetzner-sandbox/run.py",
        "tools/hetzner-sandbox/run.sh",
        "tools/hetzner-sandbox/bridge.ts",
        "tools/hetzner-sandbox/tokens.rs",
        "tools/hetzner-sandbox/sandbox.rs",
    ] {
        collect(source, Path::new(name), &mut files)?;
    }
    let mut archive = Builder::new(GzEncoder::new(
        fs::File::create(destination)?,
        Compression::fast(),
    ));
    for file in files {
        let path = source.join(&file);
        println!("cargo:rerun-if-changed={}", path.display());
        let contents = fs::read(path)?;
        let mut header = Header::new_gnu();
        header.set_mode(if file.ends_with("run.sh") {
            0o755
        } else {
            0o644
        });
        header.set_size(contents.len() as u64);
        header.set_cksum();
        archive.append_data(&mut header, file, &contents[..])?;
    }
    archive.into_inner()?.finish()?;
    if std::env::var("SPITZLI_STAGE_CLI_KIT").as_deref() == Ok("1") {
        fs::copy(destination, asset)?;
    }
    Ok(())
}
