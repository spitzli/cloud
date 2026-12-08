use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use serde::Deserialize;
use url::Url;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileStorageConfig {
    backends: BTreeMap<String, FileBackend>,
}

#[derive(Deserialize)]
#[serde(tag = "backend", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum FileBackend {
    Sftp {
        endpoint: String,
        credentials: BTreeMap<String, SftpCredentials>,
    },
    S3 {
        endpoint: Url,
        bucket: String,
        region: String,
        credentials: BTreeMap<String, S3Credentials>,
        direct_transfer_ingress_drain_seconds: Option<u64>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SftpCredentials {
    pub(crate) user: String,
    pub(crate) key_file: PathBuf,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct S3Credentials {
    pub(crate) access_key_file: PathBuf,
    pub(crate) secret_key_file: PathBuf,
}

impl FileStorageConfig {
    pub fn resolve_paths(&mut self, directory: &Path) -> anyhow::Result<()> {
        let directory = std::path::absolute(if directory.as_os_str().is_empty() {
            Path::new(".")
        } else {
            directory
        })?;
        for (name, backend) in &mut self.backends {
            anyhow::ensure!(placement_ref(name), "invalid file backend instance name");
            match backend {
                FileBackend::Sftp {
                    endpoint,
                    credentials,
                } => {
                    anyhow::ensure!(
                        valid_sftp_endpoint(endpoint),
                        "invalid SFTP backend endpoint"
                    );
                    for (reference, entry) in credentials {
                        anyhow::ensure!(
                            placement_ref(reference),
                            "invalid file credential reference"
                        );
                        anyhow::ensure!(valid_sftp_user(&entry.user), "invalid SFTP account name");
                        anyhow::ensure!(
                            file_reference(&entry.key_file),
                            "invalid SFTP key file reference"
                        );
                        entry.key_file = directory.join(&entry.key_file);
                    }
                }
                FileBackend::S3 {
                    endpoint,
                    bucket,
                    region,
                    credentials,
                    direct_transfer_ingress_drain_seconds,
                } => {
                    anyhow::ensure!(
                        valid_s3_endpoint(endpoint)
                            && valid_bucket(bucket)
                            && placement_ref(region),
                        "invalid S3 backend endpoint, bucket or region"
                    );
                    anyhow::ensure!(
                        direct_transfer_ingress_drain_seconds
                            .is_none_or(|seconds| (1..=3600).contains(&seconds)),
                        "invalid direct transfer ingress drain"
                    );
                    for (reference, entry) in credentials {
                        anyhow::ensure!(
                            placement_ref(reference),
                            "invalid file credential reference"
                        );
                        anyhow::ensure!(
                            file_reference(&entry.access_key_file)
                                && file_reference(&entry.secret_key_file),
                            "invalid S3 credential file reference"
                        );
                        entry.access_key_file = directory.join(&entry.access_key_file);
                        entry.secret_key_file = directory.join(&entry.secret_key_file);
                    }
                }
            }
        }
        Ok(())
    }

    pub fn placement_kind(
        &self,
        instance: &str,
        root: &str,
        credential_ref: &str,
    ) -> anyhow::Result<&'static str> {
        Ok(match self.placement(instance, root, credential_ref)? {
            FileBackend::Sftp { .. } => "sftp",
            FileBackend::S3 { .. } => "s3",
        })
    }

    pub(crate) fn placement(
        &self,
        instance: &str,
        root: &str,
        credential_ref: &str,
    ) -> anyhow::Result<&FileBackend> {
        anyhow::ensure!(
            root != "/" && canonical_root(root),
            "invalid scoped file area root"
        );
        let backend = self
            .backends
            .get(instance)
            .ok_or_else(|| anyhow::anyhow!("unknown file backend instance"))?;
        let assigned = match backend {
            FileBackend::Sftp { credentials, .. } => credentials.contains_key(credential_ref),
            FileBackend::S3 { credentials, .. } => credentials.contains_key(credential_ref),
        };
        anyhow::ensure!(
            assigned,
            "file credential reference is not assigned to this backend instance"
        );
        Ok(backend)
    }
}

fn file_reference(path: &Path) -> bool {
    path.file_name().is_some()
}

pub(crate) fn placement_ref(value: &str) -> bool {
    value.len() <= 63
        && value
            .as_bytes()
            .first()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && value.bytes().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'.' | b'-')
        })
}

pub(crate) fn canonical_root(value: &str) -> bool {
    value == "/"
        || (value.len() <= 512
            && value.strip_prefix('/').is_some_and(|path| {
                path.split('/').all(|segment| {
                    !matches!(segment, "" | "." | "..")
                        && segment
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
                })
            }))
}

pub(crate) fn valid_s3_endpoint(endpoint: &Url) -> bool {
    let local_fixture =
        cfg!(test) && endpoint.scheme() == "http" && endpoint.host_str() == Some("127.0.0.1");
    (endpoint.scheme() == "https" || local_fixture)
        && endpoint.host_str().is_some()
        && endpoint.port() != Some(0)
        && endpoint.path() == "/"
        && endpoint.username().is_empty()
        && endpoint.password().is_none()
        && endpoint.query().is_none()
        && endpoint.fragment().is_none()
}

pub(crate) fn valid_sftp_endpoint(endpoint: &str) -> bool {
    let authority = endpoint.strip_prefix("ssh://").unwrap_or(endpoint);
    if !authority
        .as_bytes()
        .first()
        .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'[')
        || !authority
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b':' | b'[' | b']'))
    {
        return false;
    }
    Url::parse(&format!("ssh://{authority}"))
        .is_ok_and(|url| url.host_str().is_some() && url.port() != Some(0))
}

pub(crate) fn valid_sftp_user(user: &str) -> bool {
    !user.is_empty()
        && user
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub(crate) fn valid_bucket(bucket: &str) -> bool {
    (3..=63).contains(&bucket.len())
        && bucket
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !bucket.starts_with('-')
        && !bucket.ends_with('-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_named_backends_without_accepting_foreign_credentials() -> anyhow::Result<()> {
        let mut config: FileStorageConfig = yaml_serde::from_str(
            "backends:
               box:
                 backend: sftp
                 endpoint: box.example.test:23
                 credentials:
                   area-one: { user: area_one, key_file: secrets/one }
               objects:
                 backend: s3
                 endpoint: https://objects.example.test
                 bucket: primary-files
                 region: eu-central-003
                 credentials:
                   area-two: { access_key_file: secrets/key, secret_key_file: secrets/secret }",
        )?;
        config.resolve_paths(Path::new("/operator/config"))?;
        assert_eq!(config.placement_kind("box", "/area", "area-one")?, "sftp");
        assert_eq!(config.placement_kind("objects", "/area", "area-two")?, "s3");
        for (instance, root, reference) in [
            ("box", "/area", "area-two"),
            ("objects", "/area", "missing"),
            ("missing", "/area", "area-one"),
            ("box", "/area/../other", "area-one"),
            ("objects", "/", "area-two"),
        ] {
            assert!(config.placement_kind(instance, root, reference).is_err());
        }
        Ok(())
    }
}
