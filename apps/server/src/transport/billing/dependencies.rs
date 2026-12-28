//! Private deployment approvals bound to exact manifest bytes. The operator
//! may select any verified subset, but cannot supply new paths or endpoints.
use anyhow::{Context, ensure};
use provider::registry::{
    DependencyTargets, PluginInstallation, PluginKind, PluginManifest,
    resolve_selected_dependencies,
};
use rustix::fs::{Mode, OFlags};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
};

const ROOT: &str = "billing";
const MAX_BYTES: u64 = 65_536;
const MAX_PAYMENTS: usize = 32;

#[derive(Clone, Default)]
pub(super) struct Dependencies(Option<Arc<Approved>>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileConfig {
    billing: Pin,
    #[serde(default)]
    providers: BTreeMap<String, Provider>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pin {
    manifest: PathBuf,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Provider {
    manifest: PathBuf,
    sha256: String,
    capabilities: BTreeSet<String>,
}

struct Approved {
    billing: PluginManifest,
    slot: String,
    providers: BTreeMap<String, (PluginManifest, BTreeSet<String>)>,
}

fn read(path: &Path) -> anyhow::Result<Vec<u8>> {
    let fd = rustix::fs::open(
        path,
        OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NONBLOCK,
        Mode::empty(),
    )?;
    let file = File::from(fd);
    ensure!(
        file.metadata()?.is_file(),
        "expected a regular billing approval file"
    );
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= MAX_BYTES as usize,
        "billing approval file exceeds 64 KiB"
    );
    Ok(bytes)
}

impl Pin {
    fn load(self, root: &Path, kind: PluginKind) -> anyhow::Result<PluginManifest> {
        let bytes = read(&root.join(self.manifest))?;
        ensure!(
            hex::encode(Sha256::digest(&bytes)) == self.sha256,
            "billing manifest digest mismatch"
        );
        let manifest: PluginManifest = yaml_serde::from_slice(&bytes)
            .map_err(|_| anyhow::anyhow!("invalid pinned billing manifest"))?;
        let contract = manifest
            .contracts
            .get(&kind)
            .context("missing service contract")?;
        ensure!(
            semver::VersionReq::parse("^1")?.matches(contract),
            "unsupported billing service contract"
        );
        manifest.bind_only(kind)
    }
}

fn name(value: &str) -> bool {
    value.len() <= 100
        && value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
}

impl Approved {
    fn load(path: &Path) -> anyhow::Result<Self> {
        let config: FileConfig = yaml_serde::from_slice(&read(path)?)
            .map_err(|_| anyhow::anyhow!("invalid billing dependency catalog"))?;
        let root = path
            .parent()
            .context("missing billing approval directory")?;
        let billing = config.billing.load(root, PluginKind::Billing)?;
        let mut payments = billing
            .requires
            .iter()
            .filter(|req| req.kind == PluginKind::Payment);
        let slot = payments.next().context("missing payment requirement")?;
        ensure!(
            payments.next().is_none() && slot.optional && slot.multiple && slot.contract.is_some(),
            "expected one optional multi-provider payment contract"
        );
        let required = ["checkout", "portal", "reconcile", "cancel"];
        ensure!(
            required.iter().all(|name| slot
                .capabilities
                .iter()
                .chain(&slot.capability)
                .any(|s| s == name)),
            "billing payment contract lacks required operations"
        );
        let slot = slot.installation.clone();
        ensure!(
            config.providers.len() <= MAX_PAYMENTS,
            "too many payment providers"
        );
        let mut providers = BTreeMap::new();
        for (alias, p) in config.providers {
            ensure!(
                name(&alias) && p.capabilities.len() <= 64,
                "invalid payment provider alias or capabilities"
            );
            let manifest = Pin {
                manifest: p.manifest,
                sha256: p.sha256,
            }
            .load(root, PluginKind::Payment)?;
            providers.insert(alias, (manifest, p.capabilities));
        }
        let approved = Self {
            billing,
            slot,
            providers,
        };
        // Check the whole deployment, including dormant entries. A missing
        // dependency cannot be hidden behind a currently unused provider.
        approved.resolve(&approved.providers.keys().map(String::as_str).collect())?;
        approved.resolve(&BTreeSet::new())?;
        Ok(approved)
    }

    fn resolve(&self, selected: &BTreeSet<&str>) -> anyhow::Result<()> {
        let mut graph = BTreeMap::new();
        let mut targets = Vec::new();
        for alias in selected {
            let (manifest, capabilities) = self
                .providers
                .get(*alias)
                .context("payment provider is not approved")?;
            // Namespaces prevent payment aliases shadowing the billing root.
            let id = format!("payment/{alias}");
            targets.push(id.clone());
            graph.insert(
                id,
                PluginInstallation {
                    manifest: manifest.clone(),
                    capabilities: capabilities.clone(),
                    bindings: BTreeMap::new(),
                },
            );
        }
        let mut bindings = BTreeMap::new();
        if !targets.is_empty() {
            bindings.insert(self.slot.clone(), DependencyTargets::Many(targets));
        }
        graph.insert(
            ROOT.into(),
            PluginInstallation {
                manifest: self.billing.clone(),
                capabilities: BTreeSet::new(),
                bindings,
            },
        );
        resolve_selected_dependencies(&graph, [ROOT])?;
        Ok(())
    }
}

impl Dependencies {
    pub(super) fn from_env() -> anyhow::Result<Self> {
        env::var_os("CLOUD_BILLING_DEPENDENCIES_FILE")
            .map(|path| Approved::load(Path::new(&path)).map(Arc::new))
            .transpose()
            .map(Self)
    }

    pub(super) fn aliases(&self) -> impl Iterator<Item = &str> {
        self.0
            .iter()
            .flat_map(|approved| approved.providers.keys().map(String::as_str))
    }

    pub(super) fn supports(&self, alias: &str, capability: &str) -> bool {
        self.0
            .as_ref()
            .and_then(|a| a.providers.get(alias))
            .is_some_and(|(_, capabilities)| capabilities.contains(capability))
    }
    pub(super) fn permits(&self, alias: &str) -> bool {
        self.0
            .as_ref()
            .is_some_and(|approved| approved.providers.contains_key(alias))
    }

    pub(super) fn validate(&self, action: &str, input: &Value) -> bool {
        let mut selected = BTreeSet::new();
        match action {
            "configure" => {
                let Some(ids) = input["data"]["providers"].as_array() else {
                    return false;
                };
                if ids.len() > MAX_PAYMENTS
                    || !ids
                        .iter()
                        .all(|id| id.as_str().is_some_and(|s| selected.insert(s)))
                {
                    return false;
                }
            }
            "publish_offer" => {
                let Some(offer) = input["data"].as_object() else {
                    return false;
                };
                if let Some(binding) = offer.get("payment").filter(|p| !p.is_null()) {
                    let Some(alias) = binding["provider"].as_str() else {
                        return false;
                    };
                    selected.insert(alias);
                }
            }
            _ => return true,
        }
        match &self.0 {
            Some(approved) => approved.resolve(&selected).is_ok(),
            None => selected.is_empty(),
        }
    }
}

#[cfg(test)]
mod tests;
