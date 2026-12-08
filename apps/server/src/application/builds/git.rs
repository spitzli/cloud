use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use rustix::process::{Pid, Signal, geteuid, kill_process_group};
use serde::{Deserialize, Serialize};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};
use url::Url;

const FETCH_TIMEOUT: Duration = Duration::from_secs(45);
const MAX_TOKEN_BYTES: u64 = 4096;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteGit {
    url: String,
    username: String,
    token_file: PathBuf,
    ca_file: Option<PathBuf>,
}

impl RemoteGit {
    pub(super) fn url(&self) -> &str {
        &self.url
    }

    pub(super) fn resolve_paths(&mut self, base: &Path) {
        self.token_file = base.join(&self.token_file);
        if let Some(ca_file) = &mut self.ca_file {
            *ca_file = base.join(&*ca_file);
        }
    }

    pub(super) fn validate(&mut self) -> anyhow::Result<()> {
        let url = Url::parse(&self.url).map_err(|_| anyhow::anyhow!("invalid private Git URL"))?;
        anyhow::ensure!(
            url.scheme() == "https"
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && url.path() != "/",
            "private Git requires a credential-free HTTPS repository URL",
        );
        anyhow::ensure!(
            (1..=128).contains(&self.username.len())
                && self
                    .username
                    .bytes()
                    .all(|byte| byte.is_ascii_graphic() && byte != b':'),
            "invalid private Git username",
        );
        self.url = url.into();
        Ok(())
    }
}

pub(super) async fn fetch(
    remote: &RemoteGit,
    branch: &str,
    commit: &str,
) -> Option<tempfile::TempDir> {
    timeout(FETCH_TIMEOUT, fetch_branch(remote, branch, commit))
        .await
        .ok()
        .flatten()
}

async fn fetch_branch(remote: &RemoteGit, branch: &str, commit: &str) -> Option<tempfile::TempDir> {
    let path = tempfile::Builder::new()
        .prefix("spitzli-private-git-")
        .tempdir()
        .ok()?;
    let format = if commit.len() == 40 {
        "--object-format=sha1"
    } else {
        "--object-format=sha256"
    };
    if !git()
        .args(["init", "--bare", "--quiet", "--template=", format])
        .arg(path.path())
        .status()
        .await
        .ok()?
        .success()
    {
        return None;
    }
    let file = tokio::fs::File::open(&remote.token_file).await.ok()?;
    let metadata = file.metadata().await.ok()?;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    if !metadata.is_file()
        || metadata.uid() != geteuid().as_raw()
        || metadata.permissions().mode() & 0o077 != 0
    {
        return None;
    }
    let mut token = String::new();
    if file
        .take(MAX_TOKEN_BYTES + 1)
        .read_to_string(&mut token)
        .await
        .ok()? as u64
        > MAX_TOKEN_BYTES
    {
        return None;
    }
    let token = token.trim_end_matches(['\r', '\n']);
    if token.is_empty() || !token.bytes().all(|byte| byte.is_ascii_graphic()) {
        return None;
    }
    let auth = STANDARD.encode(format!("{}:{token}", remote.username));
    let mut git = git();
    git.arg("-C")
        .arg(path.path())
        .args([
            "-c",
            "protocol.allow=never",
            "-c",
            "protocol.https.allow=always",
            "-c",
            "credential.helper=",
            "-c",
            "http.followRedirects=false",
            "-c",
            "http.sslVerify=true",
            "-c",
            "transfer.fsckObjects=true",
            "-c",
            "core.hooksPath=/dev/null",
        ])
        // The extra header stays in this fetch process and is scoped to the configured URL.
        .env("GIT_ALLOW_PROTOCOL", "https")
        .env("HOME", path.path())
        .env("GIT_CONFIG_COUNT", "1")
        .env(
            "GIT_CONFIG_KEY_0",
            format!("http.{}.extraHeader", remote.url),
        )
        .env("GIT_CONFIG_VALUE_0", format!("Authorization: Basic {auth}"));
    if let Some(ca_file) = &remote.ca_file {
        git.env("GIT_SSL_CAINFO", ca_file);
    }
    let refspec = format!("{branch}:{branch}");
    git.args([
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--no-auto-maintenance",
        "--",
        &remote.url,
        &refspec,
    ]);
    run_fetch(git).await?.then_some(path)
}

pub(super) struct ProcessGroup(Option<Pid>);

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if let Some(group) = self.0 {
            let _ = kill_process_group(group, Signal::KILL);
        }
    }
}

impl ProcessGroup {
    pub(super) fn disarm(mut self) {
        self.0 = None;
    }
}

pub(super) fn spawn_in_group(
    command: &mut Command,
) -> Option<(tokio::process::Child, ProcessGroup)> {
    let child = command.process_group(0).spawn().ok()?;
    let pid = Pid::from_raw(i32::try_from(child.id()?).ok()?)?;
    Some((child, ProcessGroup(Some(pid))))
}

async fn run_fetch(mut git: Command) -> Option<bool> {
    // The HTTPS transport helper inherits the credential. Cancel its whole group on timeout.
    let (mut child, group) = spawn_in_group(&mut git)?;
    let status = child.wait().await.ok()?;
    group.disarm();
    Some(status.success())
}

pub(super) async fn reachable(
    repository: &Path,
    branch: &str,
    commit: &str,
    head_only: bool,
) -> bool {
    if head_only {
        return git()
            .args(["--no-replace-objects", "-C"])
            .arg(repository)
            .args(["rev-parse", "--verify", &format!("{branch}^{{commit}}")])
            .stdout(Stdio::piped())
            .output()
            .await
            .is_ok_and(|output| {
                output.status.success()
                    && output.stdout.strip_suffix(
                        b"
",
                    ) == Some(commit.as_bytes())
            });
    }
    let kind = git()
        .args(["--no-replace-objects", "-C"])
        .arg(repository)
        .args(["cat-file", "-t", commit])
        .stdout(Stdio::piped())
        .output()
        .await;
    if !kind.is_ok_and(|output| output.status.success() && output.stdout == b"commit\n") {
        return false;
    }
    git()
        .args(["--no-replace-objects", "-C"])
        .arg(repository)
        .args(["merge-base", "--is-ancestor", commit, branch])
        .status()
        .await
        .is_ok_and(|status| status.success())
}

fn git() -> Command {
    let mut command = Command::new("git");
    command
        .env_clear()
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if let Some(path) = std::env::var_os("PATH") {
        command.env("PATH", path);
    }
    command
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancelling_a_fetch_terminates_its_helper() {
        let scratch = tempfile::tempdir().unwrap();
        let ready = scratch.path().join("helper-started");
        let late = scratch.path().join("helper-survived");
        let mut command = Command::new("sh");
        command
            .args([
                "-c",
                r#"(sleep 1; printf late > "$2") & printf ready > "$1"; wait"#,
                "fetch-fixture",
            ])
            .arg(&ready)
            .arg(&late)
            .kill_on_drop(true);
        let fetch = tokio::spawn(run_fetch(command));
        timeout(Duration::from_secs(2), async {
            while !ready.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        fetch.abort();
        assert!(fetch.await.unwrap_err().is_cancelled());
        tokio::time::sleep(Duration::from_millis(1100)).await;
        assert!(!late.exists());
    }

    #[test]
    fn rejects_git_urls_that_could_expose_credentials_or_change_transport() {
        for address in [
            "http://git.example/app.git",
            "https://git.example/",
            "https://user:pass@git.example/app.git",
            "https://git.example/app.git?ref=main",
            "https://git.example/app.git#main",
        ] {
            let mut remote = RemoteGit {
                url: address.into(),
                username: "bot".into(),
                token_file: "/test/token".into(),
                ca_file: None,
            };
            assert!(remote.validate().is_err(), "{address}");
        }
    }
}
