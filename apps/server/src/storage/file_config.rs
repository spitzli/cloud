use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct FileStorageConfig {
    backends: BTreeMap<String, FileBackend>,
    #[serde(default)]
    placement: BTreeMap<String, PlacementPolicy>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PlacementPolicy {
    default: Option<String>,
    #[serde(default)]
    workspaces: BTreeMap<String, String>,
}

#[derive(Clone, Deserialize, Serialize)]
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

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SftpCredentials {
    pub(crate) user: String,
    pub(crate) key_file: PathBuf,
}

#[derive(Clone, Deserialize, Serialize)]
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
        for (purpose, policy) in &self.placement {
            anyhow::ensure!(placement_ref(purpose), "invalid storage placement purpose");
            anyhow::ensure!(
                policy.default.is_some() || !policy.workspaces.is_empty(),
                "storage placement policy has no destinations"
            );
            anyhow::ensure!(
                policy
                    .workspaces
                    .keys()
                    .all(|workspace| wire::id::parse(workspace).is_some()),
                "invalid workspace in storage placement policy"
            );
            anyhow::ensure!(
                policy
                    .default
                    .iter()
                    .chain(policy.workspaces.values())
                    .all(|instance| self.backends.contains_key(instance)),
                "storage placement policy references an unknown backend"
            );
        }
        Ok(())
    }

    pub fn select(&self, purpose: &str, workspace: i64) -> anyhow::Result<&str> {
        let policy = self
            .placement
            .get(purpose)
            .ok_or_else(|| anyhow::anyhow!("unknown storage placement purpose"))?;
        policy
            .workspaces
            .get(&workspace.to_string())
            .or(policy.default.as_ref())
            .map(String::as_str)
            .ok_or_else(|| {
                anyhow::anyhow!("no storage placement configured for this workspace and purpose")
            })
    }

    pub(crate) fn validate_for_database(&self) -> anyhow::Result<()> {
        self.clone().resolve_paths(Path::new("/"))?;
        let mut destinations = BTreeSet::new();
        let mut referenced = BTreeSet::new();
        let mut valid_reference = |path: &Path| {
            path.components().count() == 1
                && path.to_str().is_some_and(placement_ref)
                && referenced.insert(path.to_owned())
        };
        for backend in self.backends.values() {
            let (destination, valid) = match backend {
                FileBackend::Sftp {
                    endpoint,
                    credentials,
                } => {
                    let authority = endpoint.strip_prefix("ssh://").unwrap_or(endpoint);
                    let url = Url::parse(&format!("ssh://{authority}"))?;
                    (
                        ("sftp", placement_host(&url), url.port().unwrap_or(22), ""),
                        credentials
                            .values()
                            .all(|entry| valid_reference(&entry.key_file)),
                    )
                }
                FileBackend::S3 {
                    endpoint,
                    bucket,
                    credentials,
                    ..
                } => (
                    (
                        "s3",
                        placement_host(endpoint),
                        endpoint.port_or_known_default().unwrap_or(443),
                        bucket.as_str(),
                    ),
                    credentials.values().all(|entry| {
                        valid_reference(&entry.access_key_file)
                            && valid_reference(&entry.secret_key_file)
                    }),
                ),
            };
            anyhow::ensure!(
                destinations.insert(destination),
                "managed file backend has a duplicate destination"
            );
            anyhow::ensure!(
                valid,
                "managed storage credentials must use unique opaque single-component secret references"
            );
        }
        Ok(())
    }

    pub(crate) fn pinned_destination(
        &self,
        instance: &str,
        reference: &str,
    ) -> anyhow::Result<serde_json::Value> {
        let entry = self
            .backends
            .get(instance)
            .ok_or_else(|| anyhow::anyhow!("bound storage backend is missing"))?;
        let mut value = serde_json::to_value(entry)?;
        let credential = value["credentials"]
            .get(reference)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("bound storage credential reference is missing"))?;
        value["credentials"] = credential;
        value
            .as_object_mut()
            .ok_or_else(|| anyhow::anyhow!("invalid storage backend record"))?
            .remove("direct_transfer_ingress_drain_seconds");
        Ok(value)
    }

    pub(crate) fn validate_hosts(&self, allowed: &BTreeSet<String>) -> anyhow::Result<()> {
        for backend in self.backends.values() {
            let host = match backend {
                FileBackend::Sftp { endpoint, .. } => {
                    let authority = endpoint.strip_prefix("ssh://").unwrap_or(endpoint);
                    Url::parse(&format!("ssh://{authority}"))?
                        .host_str()
                        .map(str::to_ascii_lowercase)
                }
                FileBackend::S3 { endpoint, .. } => {
                    endpoint.host_str().map(str::to_ascii_lowercase)
                }
            };
            anyhow::ensure!(
                host.is_some_and(|host| allowed.contains(&host)),
                "file backend host is outside the bootstrap allowlist"
            );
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

fn placement_host(url: &Url) -> String {
    url.host_str()
        .unwrap_or_default()
        .trim_end_matches('.')
        .to_ascii_lowercase()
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

    #[test]
    fn managed_instances_cannot_alias_the_same_namespace() -> anyhow::Result<()> {
        let config: FileStorageConfig = yaml_serde::from_str(
            "backends:
               first:
                 backend: sftp
                 endpoint: box.example.test
                 credentials: { main: { user: main, key_file: first } }
               alias:
                 backend: sftp
                 endpoint: ssh://BOX.EXAMPLE.TEST.:22
                 credentials: { other: { user: other, key_file: second } }",
        )?;
        assert!(
            config
                .validate_for_database()
                .unwrap_err()
                .to_string()
                .contains("duplicate destination")
        );
        Ok(())
    }
}
