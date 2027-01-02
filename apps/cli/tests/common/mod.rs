use std::path::Path;
use tokio::process::Command;

pub fn cli(root: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_spitzli"));
    cmd.env_clear().current_dir(root).env("HOME", root);
    #[cfg(windows)]
    {
        for key in [
            "SystemRoot",
            "SystemDrive",
            "WINDIR",
            "PSModulePath",
            "PATH",
            "USERPROFILE",
        ] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        cmd.env("LOCALAPPDATA", root)
            .env("TEMP", root)
            .env("TMP", root);
    }
    cmd
}

#[cfg(unix)]
pub fn protect(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

#[cfg(windows)]
pub fn protect(path: &Path) {
    let status = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            include_str!("../../src/auth/private.ps1"),
        ])
        .env("SPITZLI_ACL_PATH", path)
        .env("SPITZLI_ACL_OPERATION", "protect")
        .status()
        .unwrap();
    assert!(status.success());
}
