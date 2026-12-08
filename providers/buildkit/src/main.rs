use std::{env, fs::File, path::Path, process::Stdio, time::Duration};

use anyhow::{Context, Result, ensure};
use serde::Serialize;
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

const GIT_TIMEOUT: Duration = Duration::from_secs(30);
const BUILD_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_CONTEXT: u64 = 256 * 1024 * 1024;

#[derive(Serialize)]
struct Build<'a> {
    commit: &'a str,
    image: String,
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [repository, commit, image_repository] = args.as_slice() else {
        anyhow::bail!("usage: git-builder REPOSITORY FULL_COMMIT IMAGE_REPOSITORY");
    };
    let commit = commit.to_str().context("commit ID must be UTF-8")?;
    let image_repository = image_repository
        .to_str()
        .context("image repository must be UTF-8")?;
    ensure!(
        provider::validate_commit(commit),
        "expected the full lowercase Git commit ID",
    );
    let (registry, repository_path) = image_repository
        .split_once('/')
        .context("expected a local registry and repository")?;
    let (host, port) = registry
        .split_once(':')
        .context("expected an explicit registry port")?;
    ensure!(
        matches!(host, "localhost" | "127.0.0.1")
            && port.parse::<u16>().is_ok_and(|value| value != 0)
            && !repository_path.contains(':')
            && repository_path.split('/').all(|segment| segment
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric))
            && provider::validate_image(&format!("{image_repository}@sha256:{}", "0".repeat(64))),
        "the development builder requires a loopback registry and a repository without a tag",
    );
    let repository = Path::new(repository)
        .canonicalize()
        .context("open the local Git repository")?;
    ensure!(repository.is_dir(), "expected a local Git directory");
    let scratch = tempfile::tempdir().context("create a private build directory")?;
    let snapshot = scratch.path().join("source");
    let archive = scratch.path().join("context.tar");
    tracing::info!(commit, registry, "local Git build started");
    timeout(
        GIT_TIMEOUT,
        source_archive(&repository, commit, &snapshot, &archive),
    )
    .await
    .context("Git archive timed out")??;

    // Keep Docker's plugin lookup without sharing the operator's auth config or credential helpers.
    let plugins = env::var_os("DOCKER_CONFIG")
        .map(std::path::PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|home| Path::new(&home).join(".docker")));
    if let Some(plugins) = plugins {
        std::fs::write(
            scratch.path().join("config.json"),
            serde_json::to_vec(
                &serde_json::json!({"cliPluginsExtraDirs": [plugins.join("cli-plugins")]}),
            )?,
        )?;
    }

    let metadata = scratch.path().join("metadata.json");
    let tag = format!("{image_repository}:git-{commit}");
    let status = timeout(
        BUILD_TIMEOUT,
        command("docker")
            .arg("--config")
            .arg(scratch.path())
            .args([
                "--host",
                "unix:///var/run/docker.sock",
                "buildx",
                "build",
                "--builder",
                "default",
            ])
            .args([
                "--network=none",
                "--progress=plain",
                "--provenance=false",
                "--sbom=false",
            ])
            .args([
                "--label",
                &format!("org.opencontainers.image.revision={commit}"),
            ])
            .args([
                "--output",
                "type=registry,oci-mediatypes=true",
                "--tag",
                &tag,
            ])
            .arg("--metadata-file")
            .arg(&metadata)
            .arg("-")
            .stdin(File::open(&archive)?)
            .stderr(Stdio::inherit())
            .stdout(std::io::stderr())
            .status(),
    )
    .await
    .context("BuildKit timed out")??;
    ensure!(status.success(), "BuildKit did not publish an image");

    let metadata: serde_json::Value = serde_json::from_slice(&std::fs::read(metadata)?)?;
    let digest = metadata["containerimage.digest"]
        .as_str()
        .context("BuildKit did not return an image digest")?;
    let image = format!("{image_repository}@{digest}");
    ensure!(
        provider::validate_image(&image),
        "BuildKit returned an invalid image digest"
    );
    tracing::info!(commit, image, "local Git build published");
    println!("{}", serde_json::to_string(&Build { commit, image })?);
    Ok(())
}

async fn source_archive(
    repository: &Path,
    commit: &str,
    snapshot: &Path,
    archive_path: &Path,
) -> Result<()> {
    let objects = git(repository)
        .args([
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "objects",
        ])
        .stderr(Stdio::null())
        .output()
        .await?;
    ensure!(objects.status.success(), "locate the Git object database");
    let objects = std::str::from_utf8(&objects.stdout)?.trim_end_matches('\n');
    ensure!(
        Path::new(objects).is_absolute(),
        "expected an absolute Git object directory"
    );
    let format = if commit.len() == 40 {
        "--object-format=sha1"
    } else {
        "--object-format=sha256"
    };
    // Read objects in a clean Git directory so local refs, config and info/attributes cannot change the archive.
    let initialized = command("git")
        .args(["init", "--bare", "--quiet", "--template=", format])
        .arg(snapshot)
        .status()
        .await?;
    ensure!(
        initialized.success(),
        "initialize an isolated Git archive view"
    );
    let exact = git(snapshot)
        .env("GIT_OBJECT_DIRECTORY", objects)
        .args([
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{commit}^{{commit}}"),
        ])
        .stderr(Stdio::null())
        .output()
        .await?;
    ensure!(
        exact.status.success() && String::from_utf8_lossy(&exact.stdout).trim() == commit,
        "the supplied object is not an exact commit in this repository",
    );
    let mut child = git(snapshot)
        .env("GIT_OBJECT_DIRECTORY", objects)
        .args(["archive", "--format=tar", commit])
        .stdout(Stdio::piped())
        .spawn()?;
    let output = child.stdout.take().context("open the Git archive stream")?;
    let mut archive = tokio::fs::File::create(archive_path).await?;
    let written = tokio::io::copy(&mut output.take(MAX_CONTEXT + 1), &mut archive).await?;
    ensure!(written <= MAX_CONTEXT, "Git build context exceeds 256 MiB");
    ensure!(child.wait().await?.success(), "git archive failed");
    Ok(())
}

fn git(repository: &Path) -> Command {
    let mut git = command("git");
    git.env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .args([
            "--no-replace-objects",
            "-c",
            "core.attributesFile=/dev/null",
            "-C",
        ])
        .arg(repository);
    git
}

fn command(program: &str) -> Command {
    let mut command = Command::new(program);
    command.env_clear().kill_on_drop(true);
    if let Some(path) = env::var_os("PATH") {
        command.env("PATH", path);
    }
    command
}
