use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Display,
    str::FromStr,
};

use anyhow::{Context, ensure};
use semver::{Version, VersionReq};
use serde::{Deserialize, Deserializer, de::Error};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum PluginKind {
    Identity,
    Hosting,
    Extension,
    Queue,
    Support,
    Payment,
    Billing,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PluginManifest {
    pub name: String,
    pub kind: PluginKind,
    #[serde(deserialize_with = "parse_semver")]
    pub version: Version,
    #[serde(default)]
    pub requires: Vec<PluginRequirement>,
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
                    dependency.manifest.kind == requirement.kind,
                    "plugin installation {id:?} requires installation {target:?} of kind {:?}, found {:?}",
                    requirement.kind,
                    dependency.manifest.kind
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
        installations.get_mut("stripe").unwrap().manifest.kind = PluginKind::Identity;
        assert!(
            validate_selected_dependencies(&installations, ["subscription-billing"])
                .unwrap_err()
                .to_string()
                .contains("kind Payment, found Identity")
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
