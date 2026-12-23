use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

static ARCHIVE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/plugin-kit.tar.gz"));

pub fn private(dir: &Path) -> Result<PathBuf> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let meta = fs::symlink_metadata(dir)?;
    ensure!(
        meta.is_dir()
            && meta.uid() == rustix::process::getuid().as_raw()
            && meta.permissions().mode() & 0o077 == 0,
        "Expected an owner-only directory: {}",
        dir.display()
    );
    Ok(dir.canonicalize()?)
}
pub fn home() -> Result<PathBuf> {
    let path = if let Some(path) = env::var_os("SPITZLI_DEV_HOME") {
        PathBuf::from(path)
    } else {
        let cache = env::var_os("XDG_CACHE_HOME")
            .map(PathBuf::from)
            .or_else(|| env::var_os("HOME").map(|p| PathBuf::from(p).join(".cache")))
            .context("Set HOME, XDG_CACHE_HOME or SPITZLI_DEV_HOME")?;
        cache.join("spitzli/dev")
    };
    private(&path)
}
pub fn digest() -> String {
    format!("{:x}", Sha256::digest(ARCHIVE))
}
pub fn path(root: &Path) -> Result<std::ffi::OsString> {
    let platform = match env::consts::OS {
        "macos" => "darwin",
        other => other,
    };
    let cpu = match env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    let mut dirs = Vec::new();
    if let Ok(pkg) = root.join("node_modules/@bufbuild/buf").canonicalize() {
        let bin = pkg.join(format!("../buf-{platform}-{cpu}/bin"));
        if bin.join("buf").is_file() {
            dirs.push(bin)
        }
    }
    dirs.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()));
    Ok(env::join_paths(dirs)?)
}

pub fn bun(dir: &Path) -> Command {
    let mut cmd = Command::new("bun");
    cmd.env_clear().current_dir(dir).arg("--no-env-file");
    for name in [
        "HOME",
        "PATH",
        "TERM",
        "LANG",
        "RUSTUP_HOME",
        "CARGO_HOME",
        "BUN_INSTALL_CACHE_DIR",
        "TMPDIR",
        "NO_COLOR",
    ] {
        if let Some(value) = env::var_os(name) {
            cmd.env(name, value);
        }
    }
    cmd
}
pub fn checked(command: &mut Command, what: &str) -> Result<()> {
    let status = command
        .status()
        .with_context(|| format!("Could not run {what}. Run spitzli doctor"))?;
    ensure!(status.success(), "{what} failed ({status})");
    Ok(())
}
pub fn install(dir: &Path, frozen: bool) -> Result<()> {
    let mut cmd = bun(dir);
    // Only the package installer gets registry, proxy and trust settings.
    for key in [
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "NO_PROXY",
        "https_proxy",
        "http_proxy",
        "no_proxy",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
        "BUN_CONFIG_REGISTRY",
        "NPM_CONFIG_REGISTRY",
        "XDG_CACHE_HOME",
    ] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
    cmd.args(["install", "--ignore-scripts"]);
    if frozen {
        cmd.arg("--frozen-lockfile");
    }
    cmd.stdout(Stdio::null());
    checked(&mut cmd, "Bun dependency installation")
}
pub fn workspace() -> Result<Option<PathBuf>> {
    if let Some(dir) = env::var_os("SPITZLI_DEV_ROOT") {
        let path = PathBuf::from(dir).canonicalize()?;
        ensure!(
            path.join("tools/plugin-dev.ts").is_file(),
            "SPITZLI_DEV_ROOT does not contain the plugin workbench"
        );
        return Ok(Some(path));
    }
    let cwd = env::current_dir()?;
    Ok(cwd
        .ancestors()
        .find(|p| {
            p.join("tools/plugin-dev.ts").is_file()
                && p.join("apps/cli/src/main.rs").is_file()
                && p.join("sdk/organization.json").is_file()
        })
        .map(Path::to_owned))
}
// Outside a checkout, use the exact bundled sources and frozen dependency graph.
// Publish only a completely installed directory. Failed installs are disposable.
pub fn runtime() -> Result<PathBuf> {
    if let Some(path) = workspace()? {
        if !path.join("node_modules/vite").is_dir() {
            install(&path, true)?;
        }
        return Ok(path);
    }
    let cache = home()?;
    let path = cache.join(format!(
        "kit-{}-{}",
        env!("CARGO_PKG_VERSION"),
        &digest()[..16]
    ));
    if path.join(".ready").is_file() {
        return Ok(path);
    }
    let temp = tempfile::Builder::new()
        .prefix("prepare-")
        .tempdir_in(&cache)?;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(ARCHIVE));
    archive
        .unpack(temp.path())
        .context("Could not unpack the bundled CLI kit")?;
    install(temp.path(), true)?;
    fs::write(temp.path().join(".ready"), digest())?;
    if let Err(e) = fs::rename(temp.path(), &path)
        && !path.join(".ready").is_file()
    {
        return Err(e.into());
    }
    Ok(path)
}
