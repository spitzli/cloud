//! Installation-local capabilities for reading individual operator-mounted secrets.

use std::{collections::BTreeSet, fmt, fs::File, io::Read, os::fd::OwnedFd, path::Path, sync::Arc};

use rustix::fs::{Mode, OFlags, open, openat};
use tonic::{Request, Status, service::Interceptor};
use zeroize::Zeroizing;

const MAX_SECRET_BYTES: usize = 64 * 1024;
const MAX_NAMES: usize = 64;

/// Inject only into the approved installation's service. Each listed name
/// identifies one regular file directly under its operator-owned mount.
#[derive(Clone)]
pub struct InstallationSecrets(Arc<Mount>);

struct Mount {
    directory: OwnedFd,
    names: BTreeSet<String>,
}

/// Bytes are preserved exactly, including trailing newlines, and erased on drop.
pub struct SecretBytes(Zeroizing<Vec<u8>>);

impl SecretBytes {
    pub fn expose(&self) -> &[u8] {
        &self.0
    }
}

impl fmt::Debug for SecretBytes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretBytes([redacted])")
    }
}

impl fmt::Debug for InstallationSecrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("InstallationSecrets([redacted])")
    }
}

/// Contains no path, reference, OS error or secret material.
#[derive(Debug)]
pub struct SecretUnavailable;

impl fmt::Display for SecretUnavailable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("plugin secret unavailable")
    }
}

impl std::error::Error for SecretUnavailable {}

impl InstallationSecrets {
    /// Build at startup from trusted deployment configuration. Directory
    /// identity is pinned until restart; secret files may be atomically replaced.
    pub fn mount<'a>(
        directory: &Path,
        names: impl IntoIterator<Item = &'a str>,
    ) -> Result<Self, SecretUnavailable> {
        let mut allowed = BTreeSet::new();
        for name in names {
            if !(1..=128).contains(&name.len())
                || !name.as_bytes()[0].is_ascii_alphanumeric()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
                || allowed.len() == MAX_NAMES
                || !allowed.insert(name.to_owned())
            {
                return Err(SecretUnavailable);
            }
        }
        let directory = open(
            directory,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|_| SecretUnavailable)?;
        Ok(Self(Arc::new(Mount {
            directory,
            names: allowed,
        })))
    }

    /// Opens the allowlisted file afresh. Call after authorizing the operation.
    pub async fn read(&self, name: &str) -> Result<SecretBytes, SecretUnavailable> {
        let name = self.0.names.get(name).ok_or(SecretUnavailable)?.clone();
        let mount = Arc::clone(&self.0);
        tokio::task::spawn_blocking(move || {
            let fd = openat(
                &mount.directory,
                name.as_str(),
                OFlags::RDONLY
                    | OFlags::NOFOLLOW
                    | OFlags::NONBLOCK
                    | OFlags::CLOEXEC
                    | OFlags::NOCTTY,
                Mode::empty(),
            )
            .map_err(|_| SecretUnavailable)?;
            let file = File::from(fd);
            let metadata = file.metadata().map_err(|_| SecretUnavailable)?;
            if !metadata.is_file() || metadata.len() > MAX_SECRET_BYTES as u64 {
                return Err(SecretUnavailable);
            }

            // Reserve enough for the overflow sentinel so growing a secret
            // during a read cannot create an unbounded allocation.
            let mut bytes = Zeroizing::new(Vec::with_capacity(MAX_SECRET_BYTES + 1));
            file.take(MAX_SECRET_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| SecretUnavailable)?;
            if bytes.is_empty() || bytes.len() > MAX_SECRET_BYTES {
                return Err(SecretUnavailable);
            }
            Ok(SecretBytes(bytes))
        })
        .await
        .map_err(|_| SecretUnavailable)?
    }
}

/// Register inside the private PluginServer's authentication layer for this service.
/// The capability lives only in local request extensions.
impl Interceptor for InstallationSecrets {
    fn call(&mut self, mut request: Request<()>) -> Result<Request<()>, Status> {
        request.extensions_mut().insert(self.clone());
        Ok(request)
    }
}

#[cfg(test)]
mod tests;
