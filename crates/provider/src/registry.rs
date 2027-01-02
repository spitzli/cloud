use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Display,
    str::FromStr,
};

use anyhow::{Context, ensure};
use semver::{Op, Version, VersionReq};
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
    Invoicing,
    Accounting,
    Tax,
    Metering,
    Entitlements,
    Ai,
    Backup,
    Build,
    Certificate,
    ContainerRegistry,
    Git,
    Mail,
    Network,
    Notification,
    Observability,
    Registrar,
    Secrets,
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

/// Version of the embedded UI bridge protocol served by this host. It moves
/// independently of Core, Console and plugin releases.
pub const UI_BRIDGE_VERSION: Version = Version::new(1, 0, 0);

/// Host interfaces a release can declare a range for.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostVersions {
    pub core: Version,
    pub ui_bridge: Version,
}

impl HostVersions {
    /// A pre-release or rebuilt Core admits the ranges of its final release.
    /// Otherwise `>=0.2.0, <0.3.0` would reject `0.2.0-rc.1`.
    pub fn new(core: Version) -> Self {
        Self {
            core: Version::new(core.major, core.minor, core.patch),
            ui_bridge: UI_BRIDGE_VERSION,
        }
    }

    /// This crate shares the workspace version with Core.
    pub fn current() -> Self {
        let part = |text: &str| text.parse().unwrap_or_default();
        Self::new(Version::new(
            part(env!("CARGO_PKG_VERSION_MAJOR")),
            part(env!("CARGO_PKG_VERSION_MINOR")),
            part(env!("CARGO_PKG_VERSION_PATCH")),
        ))
    }
}

/// Ranges of host interfaces a release was built for. An absent range makes
/// no claim and is admitted. The UI bridge is negotiated separately from Core.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Compatibility {
    #[serde(default, deserialize_with = "parse_host_range")]
    pub core: Option<VersionReq>,
    #[serde(default, deserialize_with = "parse_host_range")]
    pub ui_bridge: Option<VersionReq>,
}

/// An open-ended range would approve every future breaking host release.
fn parse_host_range<'de, D: Deserializer<'de>>(value: D) -> Result<Option<VersionReq>, D::Error> {
    let range: VersionReq = parse_semver(value)?;
    if range
        .comparators
        .iter()
        .all(|c| matches!(c.op, Op::Greater | Op::GreaterEq))
    {
        return Err(D::Error::custom(
            "compatibility range requires an upper bound",
        ));
    }
    Ok(Some(range))
}

#[derive(Clone, Debug, Deserialize)]
#[serde(try_from = "ManifestFields")]
pub struct PluginManifest {
    pub name: String,
    kinds: BTreeSet<PluginKind>,
    pub version: Version,
    pub compatibility: Compatibility,
    pub requires: Vec<PluginRequirement>,
    /// Negotiated service versions are independent of plugin releases.
    pub contracts: BTreeMap<PluginKind, Version>,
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
    compatibility: Option<Compatibility>,
    #[serde(default)]
    requires: Vec<PluginRequirement>,
    #[serde(default)]
    contracts: BTreeMap<PluginKind, String>,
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
        let contracts = fields
            .contracts
            .into_iter()
            .map(|(kind, version)| {
                if !kinds.contains(&kind) {
                    return Err("contract declared for unsupported plugin kind");
                }
                Ok((
                    kind,
                    Version::parse(&version).map_err(|_| "invalid provider contract version")?,
                ))
            })
            .collect::<Result<_, _>>()?;
        if fields.requires.len() > 32 || fields.requires.iter().any(|r| !r.valid()) {
            return Err("invalid plugin requirement");
        }
        if fields
            .compatibility
            .as_ref()
            .is_some_and(|c| c.core.is_none() && c.ui_bridge.is_none())
        {
            return Err("compatibility must declare a host range");
        }
        Ok(Self {
            contracts,
            name: fields.name,
            kinds,
            version: fields.version,
            compatibility: fields.compatibility.unwrap_or_default(),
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

    /// Reject a release built for another Core or UI bridge generation.
    pub fn check_host(&self, host: &HostVersions) -> anyhow::Result<()> {
        for (label, range, found) in [
            ("Core", &self.compatibility.core, &host.core),
            ("UI bridge", &self.compatibility.ui_bridge, &host.ui_bridge),
        ] {
            if let Some(range) = range {
                ensure!(
                    range.matches(found),
                    "plugin {:?} {} requires {label} {range}, host provides {found}",
                    self.name,
                    self.version
                );
            }
        }
        Ok(())
    }

    /// Keep declared capabilities separate from the services verified by this host.
    pub fn bind_only(mut self, kind: PluginKind) -> anyhow::Result<Self> {
        ensure!(
            self.provides(kind),
            "plugin {:?} does not provide {kind:?}",
            self.name
        );
        self.kinds.retain(|candidate| *candidate == kind);
        self.contracts.retain(|candidate, _| *candidate == kind);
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
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default, deserialize_with = "parse_optional_range")]
    pub contract: Option<VersionReq>,
    #[serde(default)]
    pub multiple: bool,
    #[serde(default)]
    pub optional: bool,
}

impl PluginRequirement {
    fn features(&self) -> impl Iterator<Item = &String> {
        self.capability.iter().chain(&self.capabilities)
    }

    fn valid(&self) -> bool {
        !self.installation.is_empty()
            && self.installation.len() <= 128
            && self.installation.trim() == self.installation
            && !self.installation.chars().any(char::is_control)
            && valid_features(self.features())
    }
}

fn valid_features<'a>(features: impl Iterator<Item = &'a String>) -> bool {
    let mut names = BTreeSet::new();
    for feature in features {
        if names.len() >= 64
            || !names.insert(feature)
            || feature.len() > 128
            || !feature.split('.').all(|part| {
                part.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                    && part.bytes().all(|b| {
                        b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-')
                    })
            })
        {
            return false;
        }
    }
    true
}

fn parse_optional_range<'de, D: Deserializer<'de>>(
    value: D,
) -> Result<Option<VersionReq>, D::Error> {
    parse_semver(value).map(Some)
}

/// Retain scalar bindings for existing configurations. A list is an explicit
/// set of targets. Its order is preserved and does not imply automatic failover.
#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum DependencyTargets {
    One(String),
    Many(Vec<String>),
}
impl From<&str> for DependencyTargets {
    fn from(value: &str) -> Self {
        Self::One(value.to_owned())
    }
}
impl From<String> for DependencyTargets {
    fn from(value: String) -> Self {
        Self::One(value)
    }
}
impl From<Vec<String>> for DependencyTargets {
    fn from(value: Vec<String>) -> Self {
        Self::Many(value)
    }
}

/// A plain string remains valid for existing providers. Multi-provider
/// catalogs opt into PluginInstallation<DependencyTargets>.
pub trait BoundTargets {
    fn targets(&self) -> &[String];
}

impl BoundTargets for String {
    fn targets(&self) -> &[String] {
        std::slice::from_ref(self)
    }
}

impl BoundTargets for DependencyTargets {
    fn targets(&self) -> &[String] {
        match self {
            Self::One(id) => std::slice::from_ref(id),
            Self::Many(ids) => ids,
        }
    }
}

pub struct PluginInstallation<T = String> {
    pub manifest: PluginManifest,
    pub capabilities: BTreeSet<String>,
    pub bindings: BTreeMap<String, T>,
}

impl PluginInstallation {
    /// Legacy single-installation lookup for scalar configurations.
    pub fn dependency<'a>(&'a self, requirement: &'a PluginRequirement) -> &'a str {
        self.bindings
            .get(&requirement.installation)
            .unwrap_or(&requirement.installation)
    }
}

impl<T: BoundTargets> PluginInstallation<T> {
    /// Recheck a private Inspect result against the release pin. An adapter
    /// advertising additional features never expands the host-approved grant.
    /// Actual deployment location must still be verified independently.
    pub fn verify_inspection(
        &self,
        kind: PluginKind,
        info: &wire::providers::runtime::v1::ProviderInfo,
    ) -> anyhow::Result<()> {
        let pinned = self
            .manifest
            .contracts
            .get(&kind)
            .context("provider contract not pinned")?;
        let observed =
            Version::parse(&info.contract_version).context("invalid observed contract version")?;
        ensure!(
            pinned == &observed,
            "provider contract differs from release pin"
        );
        ensure!(
            valid_features(info.capabilities.iter()) && valid_features(self.capabilities.iter()),
            "invalid provider capabilities"
        );
        ensure!(
            self.capabilities
                .iter()
                .all(|k| info.capabilities.contains(k)),
            "provider missing an approved capability"
        );
        Ok(())
    }

    /// Optional and multi-provider slots never select an installation by name.
    /// Only legacy, required, single slots retain alias-as-ID resolution.
    pub fn dependencies<'a>(
        &'a self,
        requirement: &'a PluginRequirement,
    ) -> anyhow::Result<&'a [String]> {
        let targets = match self.bindings.get(&requirement.installation) {
            Some(binding) => binding.targets(),
            None if requirement.optional => return Ok(&[]),
            None if !requirement.multiple
                && requirement.contract.is_none()
                && requirement.capabilities.is_empty() =>
            {
                std::slice::from_ref(&requirement.installation)
            }
            None => anyhow::bail!(
                "missing explicit binding for {:?}",
                requirement.installation
            ),
        };
        let mut unique = BTreeSet::new();
        ensure!(
            !targets.is_empty()
                && targets.len() <= 32
                && (requirement.multiple || targets.len() == 1)
                && targets.iter().all(|id| !id.is_empty()
                    && id.trim() == id
                    && !id.chars().any(char::is_control)
                    && unique.insert(id)),
            "invalid or duplicate dependency targets for {:?}",
            requirement.installation
        );
        Ok(targets)
    }
}

/// Convert the private PluginControl binding array, retaining repeated aliases
/// so the host can validate cardinality and reject duplicate targets.
pub fn dependency_bindings(
    bindings: &[wire::plugin_control::DependencyBinding],
) -> anyhow::Result<BTreeMap<String, DependencyTargets>> {
    let mut groups = BTreeMap::<String, Vec<String>>::new();
    for binding in bindings {
        ensure!(
            wire::id::parse(&binding.installation_id).is_some(),
            "invalid dependency installation ID"
        );
        groups
            .entry(binding.requirement.clone())
            .or_default()
            .push(binding.installation_id.clone());
    }
    Ok(groups
        .into_iter()
        .map(|(alias, targets)| (alias, DependencyTargets::Many(targets)))
        .collect())
}

pub type ResolvedDependencies = BTreeMap<String, BTreeMap<String, Vec<String>>>;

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
pub fn validate_selected_dependencies<'a, T: BoundTargets>(
    installations: &'a BTreeMap<String, PluginInstallation<T>>,
    selected: impl IntoIterator<Item = &'a str>,
) -> anyhow::Result<()> {
    resolve_selected_dependencies(installations, selected).map(|_| ())
}

/// Return the verified graph for routing. Never select a provider by scanning
/// installed kinds. The caller must pass only currently enabled installations.
/// Declared host ranges are checked against this build.
pub fn resolve_selected_dependencies<'a, T: BoundTargets>(
    installations: &'a BTreeMap<String, PluginInstallation<T>>,
    selected: impl IntoIterator<Item = &'a str>,
) -> anyhow::Result<ResolvedDependencies> {
    resolve_for_host(installations, selected, &HostVersions::current())
}

/// Every unmet rule of one bound dependency, in a stable order.
fn edge_faults<T>(
    id: &str,
    requirement: &PluginRequirement,
    target: &str,
    dependency: &PluginInstallation<T>,
) -> Vec<String> {
    let mut faults = Vec::new();
    if !dependency.manifest.provides(requirement.kind) {
        faults.push(format!(
            "plugin installation {id:?} requires installation {target:?} of kind {:?}, bound kinds {:?}",
            requirement.kind, dependency.manifest.kinds
        ));
    }
    if !requirement.version.matches(&dependency.manifest.version) {
        faults.push(format!(
            "plugin installation {id:?} requires installation {target:?} version {}, found {}",
            requirement.version, dependency.manifest.version
        ));
    }
    if let Some(contract) = &requirement.contract
        && !dependency
            .manifest
            .contracts
            .get(&requirement.kind)
            .is_some_and(|version| contract.matches(version))
    {
        faults.push(format!(
            "plugin installation {id:?} requires {:?} contract {contract} from installation {target:?}",
            requirement.kind
        ));
    }
    for capability in requirement.features() {
        if !dependency.capabilities.contains(capability) {
            faults.push(format!(
                "plugin installation {id:?} requires capability {capability:?} from installation {target:?}"
            ));
        }
    }
    faults
}

/// List every rule a complete target deployment breaks. Unlike routing, this
/// covers each installation and reports all faults, so a planned install,
/// upgrade or removal can be compared with the deployment it replaces.
/// Pass every installed entry, enabled or not, with the capabilities its
/// release advertises. An empty set means the target is consistent.
pub fn target_violations<T: BoundTargets>(
    installations: &BTreeMap<String, PluginInstallation<T>>,
    host: &HostVersions,
) -> BTreeSet<String> {
    let mut faults = BTreeSet::new();
    let mut edges = BTreeMap::<&str, Vec<&str>>::new();
    for (id, entry) in installations {
        if let Err(error) = entry.manifest.check_host(host) {
            faults.insert(format!("plugin installation {id:?}: {error}"));
        }
        let names: BTreeSet<_> = entry
            .manifest
            .requires
            .iter()
            .map(|requirement| &requirement.installation)
            .collect();
        if names.len() != entry.manifest.requires.len()
            || !entry.bindings.keys().all(|name| names.contains(name))
        {
            faults.insert(format!(
                "plugin installation {id:?} has duplicate or undeclared dependency bindings"
            ));
        }
        for requirement in &entry.manifest.requires {
            let targets = match entry.dependencies(requirement) {
                Ok(targets) => targets,
                Err(error) => {
                    faults.insert(format!("plugin installation {id:?}: {error}"));
                    continue;
                }
            };
            for target in targets {
                let Some((key, dependency)) = installations.get_key_value(target) else {
                    faults.insert(format!(
                        "plugin installation {id:?} requires unavailable installation {target:?}"
                    ));
                    continue;
                };
                faults.extend(edge_faults(id, requirement, target, dependency));
                edges.entry(id.as_str()).or_default().push(key.as_str());
            }
        }
    }
    for (start, targets) in &edges {
        let mut seen = BTreeSet::new();
        let mut stack = targets.clone();
        while let Some(id) = stack.pop() {
            if id == *start {
                faults.insert(format!(
                    "plugin dependency cycle through installation {start:?}"
                ));
                break;
            }
            if seen.insert(id) {
                stack.extend(edges.get(id).into_iter().flatten().copied());
            }
        }
    }
    faults
}

/// Faults a planned change would add. Faults the current deployment already
/// has do not block an unrelated change or the step that repairs them.
pub fn introduced_violations<T: BoundTargets>(
    current: &BTreeMap<String, PluginInstallation<T>>,
    target: &BTreeMap<String, PluginInstallation<T>>,
    host: &HostVersions,
) -> BTreeSet<String> {
    let known = target_violations(current, host);
    let mut faults = target_violations(target, host);
    faults.retain(|fault| !known.contains(fault));
    faults
}

/// Resolve against an explicit host, for example a planned Core release.
pub fn resolve_for_host<'a, T: BoundTargets>(
    installations: &'a BTreeMap<String, PluginInstallation<T>>,
    selected: impl IntoIterator<Item = &'a str>,
    host: &HostVersions,
) -> anyhow::Result<ResolvedDependencies> {
    let mut routes = ResolvedDependencies::new();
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
            entry
                .manifest
                .check_host(host)
                .map_err(|error| anyhow::anyhow!("plugin installation {id:?}: {error}"))?;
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
            let aliases = routes.entry(id.to_owned()).or_default();
            for requirement in entry.manifest.requires.iter().rev() {
                let targets = entry.dependencies(requirement)?;
                aliases.insert(requirement.installation.clone(), targets.to_vec());
                for target in targets.iter().rev() {
                    let dependency = installations.get(target).with_context(|| {
                        format!("plugin installation {id:?} requires unavailable installation {target:?}")
                    })?;
                    if let Some(fault) = edge_faults(id, requirement, target, dependency)
                        .into_iter()
                        .next()
                    {
                        anyhow::bail!(fault);
                    }
                    stack.push((target.as_str(), false));
                }
            }
        }
    }
    Ok(routes)
}

#[cfg(test)]
mod dynamic_tests;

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

    fn host(core: &str) -> HostVersions {
        HostVersions::new(core.parse().unwrap())
    }

    fn manifest(body: &str) -> Result<PluginManifest, yaml_serde::Error> {
        yaml_serde::from_str(&format!(
            "name: example\nkind: payment\nversion: 1.4.0\n{body}"
        ))
    }

    #[test]
    fn direct_manifest_declares_core_and_ui_bridge_ranges() {
        let plugin =
            manifest("compatibility:\n  core: \">=0.2.0, <0.3.0\"\n  uiBridge: ^1\n").unwrap();
        plugin.check_host(&host("0.2.0")).unwrap();
        plugin.check_host(&host("0.2.7")).unwrap();
        // Release candidates and rebuilt packages belong to their final release.
        plugin.check_host(&host("0.2.0-rc.1")).unwrap();
        plugin.check_host(&host("0.2.3+build.5")).unwrap();
        for other in ["0.1.9", "0.3.0", "1.0.0"] {
            assert_eq!(
                plugin.check_host(&host(other)).unwrap_err().to_string(),
                format!(
                    "plugin \"example\" 1.4.0 requires Core >=0.2.0, <0.3.0, host provides {other}"
                )
            );
        }
        // A manifest without a declaration stays admissible.
        manifest("").unwrap().check_host(&host("9.0.0")).unwrap();
    }

    #[test]
    fn ui_bridge_is_checked_independently_of_core() {
        let plugin = manifest("compatibility:\n  uiBridge: ^1\n").unwrap();
        assert!(plugin.compatibility.core.is_none());
        let mut next = host("7.0.0");
        plugin.check_host(&next).unwrap();
        next.ui_bridge = Version::new(2, 0, 0);
        assert!(
            plugin
                .check_host(&next)
                .unwrap_err()
                .to_string()
                .contains("requires UI bridge ^1, host provides 2.0.0")
        );
        // A Core range alone makes no claim about the bridge.
        manifest("compatibility:\n  core: ^0.2\n")
            .unwrap()
            .check_host(&HostVersions {
                core: Version::new(0, 2, 0),
                ui_bridge: Version::new(2, 0, 0),
            })
            .unwrap();
    }

    #[test]
    fn rejects_open_ended_empty_or_unknown_compatibility() {
        for body in [
            "compatibility: {}",
            "compatibility:\n  core: \"*\"",
            "compatibility:\n  core: \">=0.2.0\"",
            "compatibility:\n  core: \">0.1, >=0.2.0\"",
            "compatibility:\n  uiBridge: \">=1\"",
            "compatibility:\n  core: latest",
            "compatibility:\n  console: ^0.2",
            "compatibility:\n  ui_bridge: ^1",
        ] {
            assert!(manifest(body).is_err(), "{body}");
        }
        for body in [
            "^0.2",
            "~0.2.1",
            "0.2.*",
            "=0.2.0",
            "<0.3.0",
            ">=0.2.0, <0.4.0",
        ] {
            assert!(
                manifest(&format!("compatibility:\n  core: \"{body}\"")).is_ok(),
                "{body}"
            );
        }
    }

    #[test]
    fn current_host_matches_this_workspace_release() {
        let current = HostVersions::current();
        let package: Version = env!("CARGO_PKG_VERSION").parse().unwrap();
        assert_eq!(
            (current.core.major, current.core.minor, current.core.patch),
            (package.major, package.minor, package.patch)
        );
        assert!(current.core.pre.is_empty() && current.core.build.is_empty());
        assert_eq!(current.ui_bridge, UI_BRIDGE_VERSION);
    }

    fn billing_and_stripe(core: &str) -> BTreeMap<String, PluginInstallation> {
        let mut installations = BTreeMap::from([
            (
                "billing".into(),
                installation(
                    &format!(
                        "kind: billing
version: 0.2.0
compatibility:
  core: \"{core}\"
contracts:
  billing: 1.0.0
requires:
  - installation: stripe
    kind: payment
    version: \"*\"
    contract: ^1
    capabilities: [checkout]"
                    ),
                    &[],
                ),
            ),
            (
                "stripe".into(),
                installation(
                    "kind: payment
version: 0.2.0
compatibility:
  core: \">=0.2.0, <0.3.0\"
contracts:
  payment: 1.0.0",
                    &["checkout"],
                ),
            ),
        ]);
        // Contract and capability slots never resolve by alias alone.
        installations
            .get_mut("billing")
            .unwrap()
            .bindings
            .insert("stripe".into(), "stripe".into());
        installations
    }

    #[test]
    fn routing_rejects_a_host_outside_any_visited_range() {
        let installations = billing_and_stripe(">=0.2.0, <0.4.0");
        resolve_for_host(&installations, ["billing"], &host("0.2.1")).unwrap();
        // The dependency, not the selected root, excludes the next minor.
        assert_eq!(
            resolve_for_host(&installations, ["billing"], &host("0.3.0"))
                .unwrap_err()
                .to_string(),
            "plugin installation \"stripe\": plugin \"example\" 0.2.0 requires Core >=0.2.0, <0.3.0, host provides 0.3.0"
        );
        assert!(
            resolve_for_host(&installations, ["billing"], &host("0.4.0"))
                .unwrap_err()
                .to_string()
                .starts_with("plugin installation \"billing\": ")
        );
        // The default entry point applies the version of this build.
        let current = HostVersions::current().core;
        let other = Version::new(current.major + 1, 0, 0);
        for (core, admitted) in [(&current, true), (&other, false)] {
            let installations = billing_and_stripe(&format!("={core}"));
            assert_eq!(
                validate_selected_dependencies(&installations, ["billing"]).is_ok(),
                admitted
            );
        }
    }

    #[test]
    fn target_graph_reports_every_fault_of_the_whole_deployment() {
        let mut installations = billing_and_stripe(">=0.2.0, <0.3.0");
        assert!(target_violations(&installations, &host("0.2.0")).is_empty());

        // A planned Core release lists each release that excludes it.
        let planned = target_violations(&installations, &host("0.3.0"));
        assert_eq!(planned.len(), 2, "{planned:?}");
        assert!(planned.iter().all(|fault| fault.contains("requires Core")));

        // An upgraded provider is checked against its dependents, even though
        // only the provider changed and nothing selected the dependent.
        let stripe = installations.get_mut("stripe").unwrap();
        stripe.manifest = yaml_serde::from_str(
            "name: example\nkind: payment\nversion: 0.3.0\ncontracts: {payment: 2.0.0}",
        )
        .unwrap();
        stripe.capabilities.clear();
        assert_eq!(
            target_violations(&installations, &host("0.2.0"))
                .into_iter()
                .collect::<Vec<_>>(),
            [
                "plugin installation \"billing\" requires Payment contract ^1 from installation \"stripe\"",
                "plugin installation \"billing\" requires capability \"checkout\" from installation \"stripe\"",
            ]
        );

        // Removing a bound provider leaves a dangling dependent.
        installations.remove("stripe");
        assert_eq!(
            target_violations(&installations, &host("0.2.0"))
                .into_iter()
                .collect::<Vec<_>>(),
            ["plugin installation \"billing\" requires unavailable installation \"stripe\""]
        );
    }

    #[test]
    fn a_change_is_blocked_only_by_the_faults_it_adds() {
        let host = host("0.2.0");
        let current = billing_and_stripe(">=0.2.0, <0.3.0");

        // Install: a release built for another Core is a new fault.
        let mut target = billing_and_stripe(">=0.2.0, <0.3.0");
        target.insert(
            "mailer".into(),
            installation(
                "kind: mail\nversion: 1.0.0\ncompatibility: {core: ^0.1}",
                &[],
            ),
        );
        let added = introduced_violations(&current, &target, &host);
        assert_eq!(added.len(), 1, "{added:?}");
        assert!(
            added
                .first()
                .unwrap()
                .starts_with("plugin installation \"mailer\": ")
        );

        // Remove: the dependent that stays bound is named.
        let mut target = billing_and_stripe(">=0.2.0, <0.3.0");
        target.remove("stripe");
        assert_eq!(introduced_violations(&current, &target, &host).len(), 1);

        // A stale release that was already installed blocks neither an
        // unrelated install nor its own replacement or removal.
        let mut stale = billing_and_stripe("^0.1");
        assert_eq!(target_violations(&stale, &host).len(), 1);
        let mut target = billing_and_stripe("^0.1");
        target.insert(
            "mailer".into(),
            installation("kind: mail\nversion: 1.0.0", &[]),
        );
        assert!(introduced_violations(&stale, &target, &host).is_empty());
        assert!(introduced_violations(&stale, &current, &host).is_empty());
        stale.remove("stripe");
        // It still cannot gain a second, independent fault unnoticed.
        assert_eq!(
            introduced_violations(&billing_and_stripe("^0.1"), &stale, &host)
                .into_iter()
                .collect::<Vec<_>>(),
            ["plugin installation \"billing\" requires unavailable installation \"stripe\""]
        );
    }

    #[test]
    fn target_graph_finds_cycles_and_invalid_bindings_without_a_root() {
        let mut installations = BTreeMap::from([
            (
                "billing".into(),
                installation(
                    "kind: billing\nversion: 1.0.0\nrequires:\n  - installation: stripe\n    kind: payment\n    version: ^3",
                    &[],
                ),
            ),
            (
                "stripe".into(),
                installation(
                    "kind: payment\nversion: 3.0.0\nrequires:\n  - installation: billing\n    kind: billing\n    version: ^1",
                    &[],
                ),
            ),
            (
                "login".into(),
                installation("kind: identity\nversion: 2.0.0", &[]),
            ),
        ]);
        assert_eq!(
            target_violations(&installations, &host("0.2.0"))
                .into_iter()
                .collect::<Vec<_>>(),
            [
                "plugin dependency cycle through installation \"billing\"",
                "plugin dependency cycle through installation \"stripe\"",
            ]
        );
        installations
            .get_mut("login")
            .unwrap()
            .bindings
            .insert("ghost".into(), "stripe".into());
        assert!(target_violations(&installations, &host("0.2.0")).contains(
            "plugin installation \"login\" has duplicate or undeclared dependency bindings"
        ));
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
