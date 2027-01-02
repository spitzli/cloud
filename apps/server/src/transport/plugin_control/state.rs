use super::*;
use catalog::{Catalog, Release, Scope};
use provider::registry::{
    DependencyTargets, HostVersions, PluginInstallation, introduced_violations,
    resolve_selected_dependencies,
};

type Graph = BTreeMap<String, PluginInstallation<DependencyTargets>>;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub(super) struct Stored {
    pub scope: Scope,
    pub plugin: String,
    pub digest: String,
    pub state: String,
    pub revision: i64,
    pub settings: Value,
    pub secrets: BTreeMap<String, String>,
    pub grants: BTreeSet<String>,
    pub dependencies: BTreeMap<String, Vec<String>>,
}
#[derive(Deserialize)]
pub(super) struct Snapshot {
    pub epoch: i64,
    pub unavailable: BTreeSet<String>,
    pub installations: BTreeMap<String, Stored>,
}
impl Snapshot {
    pub async fn read(admin: &Admin) -> Outcome<Self> {
        serde_json::from_value(admin.settings.plugin_control().await.map_err(|_| DOWN)?)
            .map_err(|_| DOWN)
    }
    pub fn get<'a>(&'a self, id: &str) -> Outcome<&'a Stored> {
        self.installations.get(id).ok_or(MISSING)
    }
}
impl Stored {
    fn available(r: &Release, scope: &Scope) -> Self {
        Self {
            scope: scope.clone(),
            plugin: r.manifest.name.clone(),
            digest: r.digest.clone(),
            state: "available".into(),
            revision: 0,
            settings: r.defaults.clone(),
            secrets: BTreeMap::new(),
            grants: BTreeSet::new(),
            dependencies: BTreeMap::new(),
        }
    }
    pub fn references(&self) -> Outcome<Vec<u8>> {
        let bytes=serde_json::to_vec(&json!({"secrets":self.secrets,"dependencies":self.dependencies,"revision":self.revision})).map_err(|_|BAD)?;
        if bytes.len() > 4096 {
            return Err(BAD);
        }
        Ok(bytes)
    }
    fn validate(&self, r: &Release) -> Outcome<()> {
        if !catalog::public_settings(&self.settings)
            || r.settings.encode(&self.settings).map_err(|_| BAD)?.len() > 4096
        {
            return Err(BAD);
        }
        if self.secrets.keys().collect::<BTreeSet<_>>() != r.slots.iter().collect()
            || !self.secrets.values().all(|v| r.aliases.contains(v))
            || !self.grants.is_subset(&r.permissions)
        {
            return Err(DENY);
        }
        Ok(())
    }
}
impl Catalog {
    pub(super) fn release(&self, id: &str, stored: &Stored) -> Outcome<&Release> {
        let approval = self.approvals.get(id).ok_or(MISSING)?;
        if stored.scope != approval.scope {
            return Err(DENY);
        }
        approval
            .releases
            .iter()
            .find(|r| r.digest == stored.digest && r.manifest.name == stored.plugin)
            .ok_or(CONFLICT)
    }
    fn available(&self, id: &str) -> Outcome<Stored> {
        let approval = self.approvals.get(id).ok_or(MISSING)?;
        Ok(Stored::available(&approval.releases[0], &approval.scope))
    }
    pub(super) fn ready(&self, s: &Snapshot, id: &str) -> Outcome<Vec<String>> {
        self.resolve(s, id, false)
    }
    fn resolve(&self, s: &Snapshot, id: &str, binding: bool) -> Outcome<Vec<String>> {
        let root = s.get(id)?;
        if !binding && root.state != "active" {
            return Err(CONFLICT);
        }
        let mut graph = BTreeMap::new();
        for (key, row) in &s.installations {
            if s.unavailable.contains(key)
                || (row.state != "active" && !(binding && key == id))
                || (row.scope != root.scope && row.scope.kind != "installation")
            {
                continue;
            }
            let Ok(r) = self.release(key, row) else {
                continue;
            };
            if !(binding && key == id) && row.validate(r).is_err() {
                continue;
            }
            graph.insert(
                key.clone(),
                PluginInstallation {
                    manifest: r.manifest.clone(),
                    capabilities: r.capabilities.intersection(&row.grants).cloned().collect(),
                    bindings: row
                        .dependencies
                        .iter()
                        .map(|(k, v)| (k.clone(), DependencyTargets::Many(v.clone())))
                        .collect(),
                },
            );
        }
        let graph = resolve_selected_dependencies(&graph, [id]).map_err(|_| CONFLICT)?;
        Ok(graph.into_keys().collect())
    }
    fn choices<'a>(
        &self,
        s: &'a Snapshot,
        id: &str,
        row: &Stored,
        req: &provider::registry::PluginRequirement,
    ) -> Vec<&'a String> {
        let host = HostVersions::current();
        s.installations
            .iter()
            .filter_map(|(target, other)| {
                if s.unavailable.contains(target)
                    || id == target
                    || other.state != "active"
                    || (other.scope != row.scope && other.scope.kind != "installation")
                {
                    return None;
                }
                let dep = self.release(target, other).ok()?;
                (dep.manifest.provides(req.kind)
                    && dep.manifest.check_host(&host).is_ok()
                    && req.version.matches(&dep.manifest.version)
                    && req.contract.as_ref().is_none_or(|v| {
                        dep.manifest
                            .contracts
                            .get(&req.kind)
                            .is_some_and(|c| v.matches(c))
                    })
                    && req
                        .capabilities
                        .iter()
                        .chain(req.capability.iter())
                        .all(|c| other.grants.contains(c) && dep.capabilities.contains(c)))
                .then_some(target)
            })
            .collect::<Vec<_>>()
    }

    /// Every installed release with its bindings, whether enabled or not.
    /// Grants are a runtime matter, so the plan uses advertised capabilities.
    fn plan(&self, s: &Snapshot) -> Graph {
        let mut graph = Graph::new();
        for (key, row) in &s.installations {
            if !matches!(row.state.as_str(), "active" | "disabled") {
                continue;
            }
            let Ok(r) = self.release(key, row) else {
                continue;
            };
            // Install and upgrade stage a disabled release before the separate
            // Bind call. Do not invent implicit edges for its empty binding set.
            let mut manifest = r.manifest.clone();
            if row.state == "disabled" && row.dependencies.is_empty() {
                manifest.requires.clear();
            }
            graph.insert(
                key.clone(),
                PluginInstallation {
                    manifest,
                    capabilities: r.capabilities.clone(),
                    bindings: row
                        .dependencies
                        .iter()
                        .map(|(k, v)| (k.clone(), DependencyTargets::Many(v.clone())))
                        .collect(),
                },
            );
        }
        graph
    }
    /// Refuse a release change that leaves any installation, including
    /// disabled dependents, with a host or dependency range it did not
    /// already violate.
    fn admit(&self, before: &Graph, s: &Snapshot, id: &str, method: &str) -> Outcome<()> {
        let faults = introduced_violations(before, &self.plan(s), &HostVersions::current());
        for fault in &faults {
            tracing::warn!(installation = id, method, %fault, "plugin change rejected by compatibility check");
        }
        if faults.is_empty() {
            Ok(())
        } else {
            Err(CONFLICT)
        }
    }
    pub(super) fn describe(&self, s: &Snapshot) -> Outcome<Value> {
        let host = HostVersions::current();
        let mut items = Vec::new();
        for (id, approval) in &self.approvals {
            let row = s
                .installations
                .get(id)
                .cloned()
                .unwrap_or(self.available(id)?);
            let Ok(r) = self.release(id, &row) else {
                // A retired digest cannot bless a different release or hide unrelated entries.
                tracing::warn!(
                    installation = id,
                    "installed release absent from approved catalog"
                );
                continue;
            };
            let actions = r
                .actions
                .iter()
                .map(|(name, action)| {
                    json!({
                        "name": name, "title": action.title, "permission": action.permission,
                        "write": action.write, "inputSchema": action.input.schema,
                        "outputSchema": action.output.schema
                    })
                })
                .collect::<Vec<_>>();
            let releases = approval
                .releases
                .iter()
                .map(|release| {
                    json!({
                        "version": release.manifest.version.to_string(), "digest": release.digest,
                        "compatible": release.manifest.check_host(&host).is_ok(),
                        "compatibility": {
                            "core": release.manifest.compatibility.core.as_ref().map(ToString::to_string),
                            "console": release.console,
                            "uiBridge": release.manifest.compatibility.ui_bridge.as_ref().map(ToString::to_string)
                        },
                        "settingsSchema": release.settings.schema, "secretSlots": release.slots,
                        "secretAliases": release.aliases
                    })
                })
                .collect::<Vec<_>>();
            let requirements = r
                .manifest
                .requires
                .iter()
                .map(|req| {
                    let choices = self.choices(s, id, &row, req);
                    json!({"name":req.installation, "kind":r.kinds[&req.installation],
                    "optional":req.optional, "multiple":req.multiple, "choices":choices})
                })
                .collect::<Vec<_>>();
            items.push(json!({
                "id":id, "plugin":row.plugin, "title":r.title,
                "version":r.manifest.version.to_string(), "digest":r.digest,
                "scope":row.scope, "state":row.state, "revision":row.revision,
                "callable":self.ready(s,id).is_ok(),
                "actions":actions, "settingsSchema":r.settings.schema,
                "settings":row.settings, "secrets":row.secrets, "secretSlots":r.slots,
                "secretAliases":r.aliases, "grants":row.grants,"permissions":r.permissions,
                "dependencies":row.dependencies,"requirements":requirements,"releases":releases,
                "ui":{"domain":row.plugin,"translations":r.translations}
            }));
        }
        Ok(json!({
            "host":{"core":host.core.to_string(),"uiBridge":host.ui_bridge.to_string()},
            "items":items
        }))
    }
    pub(super) fn transition(
        &self,
        s: &mut Snapshot,
        id: &str,
        method: &str,
        body: &Value,
    ) -> Outcome<Stored> {
        let mut row = s
            .installations
            .get(id)
            .cloned()
            .unwrap_or(self.available(id)?);
        if body["revision"] != row.revision {
            return Err(CONFLICT);
        }
        let r = self.release(id, &row)?;
        let before = self.plan(s);
        let fields = match (method, row.state.as_str()) {
            ("install", "available") => {
                let release = self.approvals[id]
                    .releases
                    .iter()
                    .find(|r| body["digest"] == r.digest)
                    .ok_or(DENY)?;
                row = Stored::available(release, &row.scope);
                row.state = "disabled".into();
                vec!["digest"]
            }
            ("activate", "disabled") => {
                let grants: Vec<String> = input(body, "grants")?;
                row.grants = grants.iter().cloned().collect();
                if grants.len() != row.grants.len() {
                    return Err(BAD);
                }
                row.validate(r)?;
                row.state = "active".into();
                vec!["grants"]
            }
            ("disable", "active") => {
                row.state = "disabled".into();
                row.grants.clear();
                vec![]
            }
            ("configure" | "upgrade", "disabled") => {
                let mut fields = vec!["settings", "secrets"];
                if method == "upgrade" {
                    let digest: String = input(body, "digest")?;
                    if row.digest == digest {
                        return Err(CONFLICT);
                    }
                    row.digest = digest;
                    row.dependencies.clear();
                    row.grants.clear();
                    fields.push("digest");
                }
                row.settings = input(body, "settings")?;
                row.secrets = input(body, "secrets")?;
                row.validate(self.release(id, &row)?)?;
                fields
            }
            ("bind", "disabled") => {
                row.dependencies = input(body, "dependencies")?;
                if row
                    .dependencies
                    .values()
                    .flatten()
                    .any(|target| target == id || !self.approvals.contains_key(target))
                {
                    return Err(BAD);
                }
                vec!["dependencies"]
            }
            ("uninstall", "disabled") => {
                if s.installations.values().any(|dep| {
                    dep.state == "active"
                        && dep
                            .dependencies
                            .values()
                            .flatten()
                            .any(|target| target == id)
                }) {
                    return Err(CONFLICT);
                }
                row.state = "uninstalled".into();
                row.settings = json!({});
                row.secrets.clear();
                row.dependencies.clear();
                row.grants.clear();
                vec![]
            }
            _ => return Err(CONFLICT),
        };
        check_fields(body, &fields)?;
        row.revision = row.revision.checked_add(1).ok_or(DOWN)?;
        row.references()?;
        s.installations.insert(id.into(), row.clone());
        if matches!(method, "install" | "upgrade") {
            // Require at least one approved, compatible choice for every
            // mandatory slot. Bind and activation still resolve the actual graph.
            for req in &self.release(id, &row)?.manifest.requires {
                if !req.optional && self.choices(s, id, &row, req).is_empty() {
                    return Err(CONFLICT);
                }
            }
        }
        if matches!(method, "install" | "upgrade" | "uninstall" | "bind") {
            self.admit(&before, s, id, method)?;
        }
        if method == "activate" {
            self.ready(s, id)?;
        }
        if method == "bind" {
            self.resolve(s, id, true)?;
        }
        Ok(row)
    }
}
