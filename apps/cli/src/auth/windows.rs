//! Keep session storage private using NTFS ACLs. The helper receives only a
//! path and an operation, never a credential or caller-supplied script text.
use std::{
    fs::{File, OpenOptions},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use anyhow::{Context, Result, ensure};

pub(super) fn system_tool(name: &str) -> Result<PathBuf> {
    let root = PathBuf::from(std::env::var_os("SystemRoot").context("missing SystemRoot")?);
    ensure!(root.is_absolute(), "invalid SystemRoot");
    Ok(root.join("System32").join(name))
}

fn acl(path: &Path, operation: &str) -> Result<()> {
    let result = Command::new(system_tool(r"WindowsPowerShell\v1.0\powershell.exe")?)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            include_str!("private.ps1"),
        ])
        .env("SPITZLI_ACL_PATH", std::path::absolute(path)?)
        .env("SPITZLI_ACL_OPERATION", operation)
        .stdin(Stdio::null())
        .output()
        .context("check private credential permissions with Windows PowerShell")?;
    ensure!(
        result.status.success(),
        "credential permissions must restrict access to the current user, SYSTEM and Administrators"
    );
    Ok(())
}

pub(super) fn protect(path: &Path) -> Result<()> {
    // Set and verify the ACL while the temporary file is still empty.
    acl(path, "protect")
}

pub(super) fn open_private(path: &Path, _require_owner: bool) -> Result<File> {
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    let file = OpenOptions::new()
        .read(true)
        .share_mode(1) // FILE_SHARE_READ only, prevent replacement during the ACL check.
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .context("open private credential file")?;
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file() && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
        "expected a regular credential file"
    );
    acl(path, "check")?;
    Ok(file)
}

#[test]
fn session_updates_keep_the_windows_file_private() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("account with ' quote.json");
    for _ in 0..2 {
        super::update(&path, |_| Ok(())).unwrap();
        assert!(super::read_sessions(&path).unwrap().accounts.is_empty());
    }
    let status = Command::new(system_tool("icacls.exe").unwrap())
        .arg(&path)
        .args(["/grant", "*S-1-1-0:(R)"])
        .status()
        .unwrap();
    assert!(status.success());
    assert!(super::read_sessions(&path).is_err());
}
