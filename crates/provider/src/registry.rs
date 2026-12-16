use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Display,
    str::FromStr,
};

use anyhow::{Context, ensure};
use semver::{Version, VersionReq};
use serde::{Deserialize, Deserializer, de::Error};

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd)]
#[serde(rename_all = "snake_case")]
pub enum PluginKind {
    Identity,
    Hosting,
    Vm,
    Cluster,
    Dns,
    Bucket,
    Extension,
    Queue,
    Database,
    Cache,
    #[serde(rename = "pubsub")]
    PubSub,
    Stream,
    Support,
    Payment,
    Billing,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum MailMode {
    Core,
    Smtp,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MailUse {
    pub mode: MailMode,
    pub required: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(try_from = "ManifestFields")]
pub struct PluginManifest {
    pub name: String,
    kinds: BTreeSet<PluginKind>,
    pub version: Version,
    pub requires: Vec<PluginRequirement>,
    pub mail: Option<MailUse>,
    pub saas: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ManifestFields {
    name: String,
    kind: Option<PluginKind>,
    capabilities: Option<Vec<PluginKind>>,
    #[serde(deserialize_with = "parse_semver")]
    version: Version,
    #[serde(default)]
    requires: Vec<PluginRequirement>,
    mail: Option<MailUse>,
    saas: Option<bool>,
}

impl TryFrom<ManifestFields> for PluginManifest {
    type Error = &'static str;

    fn try_from(fields: ManifestFields) -> Result<Self, Self::Error> {
        let kinds = match (fields.kind, fields.capabilities) {
            (Some(kind), None) => BTreeSet::from([kind]),
            (None, Some(capabilities)) if !capabilities.is_empty() => {
                let count = capabilities.len();
                let unique: BTreeSet<_> = capabilities.into_iter().collect();
                if unique.len() != count {
                    return Err("plugin capabilities must be unique");
                }
                unique
            }
            _ => return Err("specify kind or a non-empty capabilities list"),
        };
        Ok(Self {
            name: fields.name,
            kinds,
            version: fields.version,
            requires: fields.requires,
            mail: fields.mail,
            saas: fields.saas,
        })
    }
}

impl PluginManifest {
    pub fn provides(&self, kind: PluginKind) -> bool {
        self.kinds.contains(&kind)
    }

    /// Keep declared capabilities separate from the services verified by this host.
    pub fn bind_only(mut self, kind: PluginKind) -> anyhow::Result<Self> {
        ensure!(
            self.provides(kind),
            "plugin {:?} does not provide {kind:?}",
            self.name
        );
        self.kinds.retain(|candidate| *candidate == kind);
        Ok(self)
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PluginRequirement {
    pub installation: String,
    pub kind: PluginKind,
    #[serde(deserialize_with = "parse_semver")]
    pub version: VersionReq,
    pub capability: Option<String>,
}

pub struct PluginInstallation {
    pub manifest: PluginManifest,
    pub capabilities: BTreeSet<String>,
    pub bindings: BTreeMap<String, String>,
}

impl PluginInstallation {
    pub fn dependency<'a>(&'a self, requirement: &'a PluginRequirement) -> &'a str {
        self.bindings
            .get(&requirement.installation)
            .unwrap_or(&requirement.installation)
    }
}

fn parse_semver<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: FromStr,
    T::Err: Display,
{
    String::deserialize(deserializer)?
        .parse()
        .map_err(D::Error::custom)
}

/// Validate explicitly selected installations and their transitive dependencies.
/// The caller supplies enabled installations and each implementation's advertised capabilities.
pub fn validate_selected_dependencies<'a>(
    installations: &'a BTreeMap<String, PluginInstallation>,
    selected: impl IntoIterator<Item = &'a str>,
) -> anyhow::Result<()> {
    let mut resolved = BTreeSet::new();
    let mut active = BTreeSet::new();
    let mut stack = Vec::new();
    for root in selected {
        stack.push((root, false));
        while let Some((id, validated)) = stack.pop() {
            if validated {
                active.remove(id);
                resolved.insert(id);
                continue;
            }
            if resolved.contains(id) {
                continue;
            }
            ensure!(
                active.insert(id),
                "plugin dependency cycle through installation {id:?}"
            );
            let entry = installations
                .get(id)
                .with_context(|| format!("selected plugin installation {id:?} is unavailable"))?;
            stack.push((id, true));

            let names: BTreeSet<_> = entry
                .manifest
                .requires
                .iter()
                .map(|requirement| &requirement.installation)
                .collect();
            ensure!(
                names.len() == entry.manifest.requires.len()
                    && entry.bindings.keys().all(|name| names.contains(name)),
                "plugin installation {id:?} has duplicate or undeclared dependency bindings"
            );
            for requirement in entry.manifest.requires.iter().rev() {
                let target = entry.dependency(requirement);
                let dependency = installations.get(target).with_context(|| {
                    format!(
                        "plugin installation {id:?} requires unavailable installation {target:?}"
                    )
                })?;
                ensure!(
                    dependency.manifest.provides(requirement.kind),
                    "plugin installation {id:?} requires installation {target:?} of kind {:?}, bound kinds {:?}",
                    requirement.kind,
                    dependency.manifest.kinds
                );
                ensure!(
                    requirement.version.matches(&dependency.manifest.version),
                    "plugin installation {id:?} requires installation {target:?} version {}, found {}",
                    requirement.version,
                    dependency.manifest.version
                );
                if let Some(capability) = &requirement.capability {
                    ensure!(
                        dependency.capabilities.contains(capability),
                        "plugin installation {id:?} requires capability {capability:?} from installation {target:?}"
                    );
                }
                stack.push((target, false));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn installation(manifest: &str, capabilities: &[&str]) -> PluginInstallation {
        PluginInstallation {
            manifest: yaml_serde::from_str(&format!("name: example\n{manifest}")).unwrap(),
            capabilities: capabilities.iter().map(|name| (*name).into()).collect(),
            bindings: BTreeMap::new(),
        }
    }

    #[test]
    fn organization_connector_requires_the_configured_oidc_installation() {
        let mut installations = BTreeMap::from([
            (
                "company-orgs".into(),
                installation(
                    "kind: identity
version: 1.0.0
requires:
  - installation: company-login
    kind: identity
    version: ^2.1
    capability: oidc",
                    &["organizations"],
                ),
            ),
            (
                "company-login".into(),
                installation("kind: identity\nversion: 2.3.0\n", &["oidc"]),
            ),
            (
                "backup-login".into(),
                installation("kind: identity\nversion: 2.3.0\n", &["oidc"]),
            ),
        ]);
        installations
            .get_mut("company-orgs")
            .unwrap()
            .bindings
            .insert("company-login".into(), "selected-login".into());
        let login = installations.remove("company-login").unwrap();
        installations.insert("selected-login".into(), login);
        validate_selected_dependencies(&installations, ["company-orgs", "selected-login"]).unwrap();

        installations
            .get_mut("selected-login")
            .unwrap()
            .capabilities
            .clear();
        assert!(
            validate_selected_dependencies(&installations, ["company-orgs"])
                .unwrap_err()
                .to_string()
                .contains("requires capability \"oidc\"")
        );
        installations.remove("selected-login");
        assert!(
            validate_selected_dependencies(&installations, ["company-orgs"])
                .unwrap_err()
                .to_string()
                .contains("unavailable installation \"selected-login\"")
        );
    }

    #[test]
    fn billing_requires_a_compatible_payment_installation() {
        let mut installations = BTreeMap::from([
            (
                "subscription-billing".into(),
                installation(
                    "kind: billing
version: 1.0.0
requires:
  - installation: stripe
    kind: payment
    version: ^3.1",
                    &[],
                ),
            ),
            (
                "stripe".into(),
                installation("kind: payment\nversion: 3.2.0\n", &[]),
            ),
        ]);
        validate_selected_dependencies(&installations, ["subscription-billing"]).unwrap();

        let stripe = installations.get_mut("stripe").unwrap();
        stripe.manifest.version = Version::new(4, 0, 0);
        assert!(
            validate_selected_dependencies(&installations, ["subscription-billing"])
                .unwrap_err()
                .to_string()
                .contains("version ^3.1, found 4.0.0")
        );
        installations.get_mut("stripe").unwrap().manifest.kinds =
            BTreeSet::from([PluginKind::Identity]);
        assert!(
            validate_selected_dependencies(&installations, ["subscription-billing"])
                .unwrap_err()
                .to_string()
                .contains("kind Payment, bound kinds {Identity}")
        );
    }

    #[test]
    fn detects_transitive_cycles_only_in_selected_graphs() {
        let installations = BTreeMap::from([
            (
                "subscription-billing".into(),
                installation(
                    "kind: billing
version: 1.0.0
requires:
  - installation: stripe
    kind: payment
    version: ^3",
                    &[],
                ),
            ),
            (
                "stripe".into(),
                installation(
                    "kind: payment
version: 3.0.0
requires:
  - installation: subscription-billing
    kind: billing
    version: ^1",
                    &[],
                ),
            ),
            (
                "company-login".into(),
                installation("kind: identity\nversion: 2.3.0\n", &["oidc"]),
            ),
        ]);
        validate_selected_dependencies(&installations, ["company-login"]).unwrap();
        assert!(
            validate_selected_dependencies(&installations, ["subscription-billing"])
                .unwrap_err()
                .to_string()
                .contains("cycle through installation \"subscription-billing\"")
        );
    }

    #[test]
    fn one_postgres_installation_can_provide_database_and_queue() {
        let mut installations = BTreeMap::from([
            (
                "app".into(),
                installation(
                    "kind: extension
version: 1.0.0
requires:
  - installation: database
    kind: database
    version: ^1
  - installation: events
    kind: queue
    version: ^1",
                    &[],
                ),
            ),
            (
                "postgres".into(),
                installation("capabilities: [database, queue]\nversion: 1.1.0", &[]),
            ),
        ]);
        installations.get_mut("app").unwrap().bindings = BTreeMap::from([
            ("database".into(), "postgres".into()),
            ("events".into(), "postgres".into()),
        ]);
        validate_selected_dependencies(&installations, ["app"]).unwrap();

        let postgres = installations.get_mut("postgres").unwrap();
        postgres.manifest = postgres
            .manifest
            .clone()
            .bind_only(PluginKind::Database)
            .unwrap();
        assert!(
            validate_selected_dependencies(&installations, ["app"])
                .unwrap_err()
                .to_string()
                .contains("requires installation \"postgres\" of kind Queue")
        );
    }

    #[test]
    fn rejects_ambiguous_or_empty_capability_declarations() {
        for input in [
            "capabilities: []",
            "capabilities: [queue, queue]",
            "kind: queue\ncapabilities: [queue]",
            "capabilities: [unknown]",
        ] {
            assert!(
                yaml_serde::from_str::<PluginManifest>(&format!(
                    "name: example\nversion: 1.0.0\n{input}"
                ))
                .is_err()
            );
        }
    }

    #[test]
    fn rejects_invalid_manifest_versions_and_requirements() {
        assert!(
            yaml_serde::from_str::<PluginManifest>("name: test\nkind: payment\nversion: 3.0\n")
                .is_err()
        );
        assert!(
            yaml_serde::from_str::<PluginManifest>(
                "name: test
kind: billing
version: 1.0.0
requires:
  - installation: stripe
    kind: payment
    version: xyz"
            )
            .is_err()
        );
    }
}
