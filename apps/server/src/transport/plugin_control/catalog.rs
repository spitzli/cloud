use super::*;
use anyhow::{Context, Result, ensure};
use prost::Message;
use prost_reflect::{DescriptorPool, DynamicMessage, MessageDescriptor};
use provider::registry::PluginManifest;
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::Read,
    net::SocketAddr,
    path::{Path, PathBuf},
};
use tonic::transport::Channel;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Deployment {
    installations: Vec<Approval>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Approval {
    id: String,
    scope: Scope,
    releases: Vec<Pin>,
    #[cfg(feature = "postgres")]
    runtime: Option<super::runtime::Config>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pin {
    entry: PathBuf,
    sha256: String,
    endpoint: SocketAddr,
    token_file: PathBuf,
    #[serde(default)]
    secret_aliases: BTreeSet<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Package {
    manifest: Value,
    title: String,
    #[serde(default)]
    defaults: Value,
    #[serde(default)]
    translations: BTreeMap<String, BTreeMap<String, String>>,
    #[serde(default)]
    labels: BTreeMap<String, String>,
    #[serde(default)]
    schemas: BTreeMap<String, Value>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Scope {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}
impl Scope {
    pub fn wire(&self) -> Result<auth::Scope> {
        use auth::scope::Target;
        if self.kind == "installation" && self.id.is_none() {
            return Ok(auth::installation());
        }
        let id = self
            .id
            .clone()
            .filter(|v| wire::id::parse(v).is_some())
            .context("invalid scope ID")?;
        Ok(auth::Scope {
            target: Some(match self.kind.as_str() {
                "organization" => Target::OrganizationId(id),
                "workspace" => Target::WorkspaceId(id),
                "project" => Target::ProjectId(id),
                "app" => Target::AppId(id),
                _ => anyhow::bail!("invalid scope"),
            }),
        })
    }
}
pub(in crate::transport) struct Catalog {
    pub(super) approvals: BTreeMap<String, Installation>,
    pub client: reqwest::Client,
}
pub(super) struct Installation {
    pub scope: Scope,
    pub releases: Vec<Release>,
    #[cfg(feature = "postgres")]
    pub runtime: Option<super::runtime::Binding>,
}
pub(super) struct Release {
    pub descriptor_digest: Vec<u8>,
    pub settings_version: u32,
    pub digest: String,
    pub title: String,
    pub manifest: PluginManifest,
    /// Declared Console range. The Console checks it against its own release.
    pub console: Option<String>,
    pub permissions: BTreeSet<String>,
    pub capabilities: BTreeSet<String>,
    pub actions: BTreeMap<String, Action>,
    pub settings: Shape,
    pub defaults: Value,
    pub slots: BTreeSet<String>,
    pub aliases: BTreeSet<String>,
    pub translations: BTreeMap<String, BTreeMap<String, String>>,
    pub kinds: BTreeMap<String, String>,
    pub endpoint: SocketAddr,
    pub token: Arc<[u8]>,
    pub channel: Channel,
}
pub(super) struct Action {
    pub title: String,
    pub write: bool,
    pub permission: String,
    pub input: Shape,
    pub output: Shape,
    pub runtime: bool,
}
pub(super) struct Shape {
    pub schema: Value,
    pub descriptor: Option<MessageDescriptor>,
    check: jsonschema::Validator,
}
impl Shape {
    pub fn new(descriptor: Option<MessageDescriptor>, schema: Option<Value>) -> Result<Self> {
        let schema = match (schema, descriptor.as_ref()) {
            (Some(value), _) => value,
            (None, Some(d)) => {
                let mut value = crate::extension::schema::configuration(d.clone())?;
                let mut root = value["$defs"][d.full_name()].take();
                // Keep the original root in definitions for recursive message types.
                value["$defs"][d.full_name()] = root.clone();
                root["$defs"] = value["$defs"].take();
                root
            }
            _ => json!({"type":"object","properties":{},"additionalProperties":false}),
        };
        ensure!(
            schema["type"] == "object" && local_schema(&schema),
            "expected an offline object schema"
        );
        let check = jsonschema::validator_for(&schema)
            .map_err(|_| anyhow::anyhow!("invalid plugin schema"))?;
        Ok(Self {
            schema,
            descriptor,
            check,
        })
    }
    pub fn encode(&self, value: &Value) -> Result<Vec<u8>> {
        ensure!(
            value.is_object() && self.check.is_valid(value),
            "invalid plugin object"
        );
        let data = serde_json::to_vec(value)?;
        ensure!(data.len() <= 65_536, "object too large");
        if let Some(descriptor) = &self.descriptor {
            let mut de = serde_json::Deserializer::from_slice(&data);
            let msg = DynamicMessage::deserialize(descriptor.clone(), &mut de)?;
            de.end()?;
            Ok(msg.encode_to_vec())
        } else {
            Ok(data)
        }
    }
}
// Configuration is public to the installation's operators. Credentials are
// selected in a distinct alias map and must never be embedded as values.
pub(super) fn public_settings(v: &Value) -> bool {
    match v {
        Value::Array(values) => values.iter().all(public_settings),
        Value::Object(map) => map.iter().all(|(name, value)| {
            let key = name.to_ascii_lowercase().replace(['-', '_'], "");
            !matches!(
                key.as_str(),
                "secret"
                    | "password"
                    | "privatekey"
                    | "apikey"
                    | "clientsecret"
                    | "accesstoken"
                    | "refreshtoken"
                    | "token"
                    | "authorization"
                    | "cookie"
                    | "dsn"
            ) && public_settings(value)
        }),
        Value::String(s) => {
            let lower = s.to_ascii_lowercase();
            ![
                "bearer ",
                "-----begin ",
                "sk_live_",
                "sk_test_",
                "whsec_",
                "rk_test_",
                "rk_live_",
            ]
            .iter()
            .any(|prefix| lower.trim_start().starts_with(prefix))
                && !url::Url::parse(s)
                    .is_ok_and(|url| url.password().is_some() || !url.username().is_empty())
        }
        _ => true,
    }
}
fn local_schema(v: &Value) -> bool {
    match v {
        Value::Object(o) => o.iter().all(|(k, v)| match k.as_str() {
            "$ref" => v.as_str().is_some_and(|s| s.starts_with("#/")),
            "$dynamicRef" | "$recursiveRef" | "$id" | "$schema" => false,
            _ => local_schema(v),
        }),
        Value::Array(a) => a.iter().all(local_schema),
        _ => true,
    }
}
fn read(path: &Path, limit: u64) -> Result<Vec<u8>> {
    use rustix::fs::{Mode, OFlags, open};
    let file = File::from(open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )?);
    ensure!(
        file.metadata()?.is_file(),
        "expected regular plugin artifact"
    );
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= limit, "plugin artifact too large");
    Ok(bytes)
}
fn parse<T: DeserializeOwned>(v: &Value) -> Result<T> {
    serde_json::from_value(v.clone()).map_err(|_| anyhow::anyhow!("invalid release property"))
}
fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
fn artifact(root: &Path, a: &Value) -> Result<Vec<u8>> {
    let path = root.join(a["entry"].as_str().context("missing artifact entry")?);
    let bytes = read(&path, 1024 * 1024)?;
    ensure!(a["sha256"] == hash(&bytes), "artifact digest mismatch");
    Ok(bytes)
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
pub(super) fn slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 96
        && s.split('.').all(|seg| {
            seg.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                && seg.bytes().all(|c| {
                    c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'-' | b'_')
                })
        })
}
fn schema() -> Result<jsonschema::Validator> {
    let mut schema: Value = serde_json::from_str(include_str!(
        "../../../../../contracts/spitzli/plugin/manifest/v1/plugin.schema.json"
    ))?;
    let ui: Value = serde_json::from_str(include_str!(
        "../../../../../contracts/spitzli/plugin/manifest/v1/ui-plugin.schema.json"
    ))?;
    // Resolve the repository's two closed-world schemas without a network retriever.
    let bundled = serde_json::to_string(&schema)?.replace(
        "urn:spitzli:contracts:plugin:manifest:v1:ui-plugin#/$defs/",
        "#/$defs/ui_",
    );
    schema = serde_json::from_str(&bundled)?;
    for (key, value) in ui["$defs"].as_object().context("invalid UI definitions")? {
        let node = serde_json::to_string(value)?.replace("#/$defs/", "#/$defs/ui_");
        schema["$defs"][format!("ui_{key}")] = serde_json::from_str(&node)?;
    }
    jsonschema::validator_for(&schema)
        .map_err(|_| anyhow::anyhow!("invalid bundled manifest schema"))
}
impl Release {
    fn load(
        root: &Path,
        pin: Pin,
        scope: &Scope,
        validator: &jsonschema::Validator,
    ) -> Result<Self> {
        ensure!(
            pin.endpoint.ip().is_loopback() && pin.endpoint.port() > 0,
            "use a private plugin socket"
        );
        let path = root.join(&pin.entry);
        let source = read(&path, 512 * 1024)?;
        ensure!(hash(&source) == pin.sha256, "unapproved plugin package");
        let package: Package = serde_json::from_slice(&source)
            .map_err(|_| anyhow::anyhow!("invalid plugin package"))?;
        ensure!(
            package.labels.values().all(|s| !s.trim().is_empty()
                && s.len() <= 512
                && !s.chars().any(char::is_control))
                && !package.title.chars().any(char::is_control)
                && package
                    .translations
                    .values()
                    .all(|map| map.values().all(|s| s.len() <= 4096)),
            "invalid plugin message catalog"
        );
        let m = &package.manifest;
        let ui_schema: Value = serde_json::from_str(include_str!(
            "../../../../../contracts/spitzli/plugin/ui/v1/catalog-ui.schema.json"
        ))?;
        ensure!(
            jsonschema::is_valid(
                &ui_schema,
                &json!({"domain":m["id"],"translations":package.translations})
            ),
            "invalid release-specific translations"
        );
        ensure!(
            validator.is_valid(m) && array(&m["backend"]).len() == 1,
            "invalid single-service manifest"
        );
        let b = &m["backend"][0];
        let base = path.parent().context("missing plugin root")?;
        if let Some(binary) = b.pointer("/artifact/binary") {
            use rustix::fs::{Mode, OFlags, open};
            let path = base.join(
                binary["entry"]
                    .as_str()
                    .context("missing binary artifact")?,
            );
            let mut file = File::from(open(
                &path,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
                Mode::empty(),
            )?);
            ensure!(
                file.metadata()?.is_file(),
                "plugin binary must be a regular file"
            );
            let mut digest = Sha256::new();
            std::io::copy(&mut file, &mut digest)?;
            ensure!(
                hex::encode(digest.finalize()) == binary["sha256"],
                "binary digest mismatch"
            );
        }
        let descriptor = artifact(base, &b["descriptor"])?;
        let descriptor_digest = Sha256::digest(&descriptor).to_vec();
        let settings_version = m
            .pointer("/settings/schemaVersion")
            .and_then(Value::as_u64)
            .unwrap_or_default() as u32;
        let pool = DescriptorPool::decode(descriptor.as_slice())?;
        let service = pool
            .get_service_by_name(b["service"].as_str().context("service")?)
            .context("missing approved service")?;
        let mut registry = json!({"name":m["id"],"version":m["version"],"kind":b["kind"],"requires":array(&m["requires"])});
        if let Some(version) = b["contractVersion"].as_str() {
            registry["contracts"] = json!({(b["kind"].as_str().unwrap()):version});
        }
        // Core and the UI bridge are checked per installation, so one stale
        // approved release cannot take the whole catalog offline.
        let ranges: serde_json::Map<String, Value> = ["core", "uiBridge"]
            .into_iter()
            .filter_map(|name| Some((name.to_owned(), m["compatibility"].get(name)?.clone())))
            .collect();
        if !ranges.is_empty() {
            registry["compatibility"] = Value::Object(ranges);
        }
        let manifest: PluginManifest = parse(&registry)?;
        let console = m
            .pointer("/compatibility/console")
            .and_then(Value::as_str)
            .map(|range| semver::VersionReq::parse(range).map(|_| range.to_owned()))
            .transpose()
            .map_err(|_| anyhow::anyhow!("invalid Console version range"))?;
        ensure!(
            slug(&manifest.name) && !package.title.trim().is_empty() && package.title.len() <= 160,
            "invalid release name"
        );
        let capabilities: BTreeSet<String> = parse(&b["capabilities"])?;
        let permissions: BTreeSet<String> = array(&m["permissions"])
            .iter()
            .filter(|v| v["scope"] == scope.kind)
            .map(|p| parse(&p["capability"]))
            .collect::<Result<_>>()?;
        ensure!(
            permissions.is_subset(&capabilities) && permissions.len() <= 64,
            "unadvertised capabilities"
        );
        let mut actions = BTreeMap::new();
        for a in array(&m["actions"]) {
            let id: String = parse(&a["id"])?;
            let permission: String = parse(&a["capability"])?;
            ensure!(
                slug(&id)
                    && a["component"] == b["id"]
                    && a["scope"] == scope.kind
                    && permissions.contains(&permission),
                "unapproved action"
            );
            let method = service
                .methods()
                .find(|f| a["method"] == f.full_name())
                .context("undeclared action method")?;
            ensure!(
                !method.is_client_streaming() && !method.is_server_streaming(),
                "expected unary RPC"
            );
            let action = Action {
                title: package
                    .labels
                    .get(&id)
                    .cloned()
                    .unwrap_or_else(|| id.clone()),
                write: a["effect"] == "write",
                permission,
                input: Shape::new(Some(method.input()), package.schemas.get(&id).cloned())?,
                output: Shape::new(Some(method.output()), None)?,
                runtime: false,
            };
            ensure!(actions.insert(id, action).is_none(), "repeated action");
        }
        ensure!(
            package
                .schemas
                .keys()
                .all(|k| k == "settings" || actions.contains_key(k)),
            "unbound schema"
        );
        let (descriptor, slots) = if let Some(settings) = m.get("settings") {
            ensure!(
                settings["descriptor"] == b["descriptor"]
                    && array(&settings["scopes"]).contains(&json!(scope.kind)),
                "wrong settings binding"
            );
            (
                Some(
                    pool.get_message_by_name(
                        settings["message"].as_str().context("settings type")?,
                    )
                    .context("unknown settings type")?,
                ),
                array(&settings["secretSlots"])
                    .iter()
                    .map(parse)
                    .collect::<Result<BTreeSet<String>>>()?,
            )
        } else {
            ensure!(
                !package.schemas.contains_key("settings"),
                "configuration requires a descriptor"
            );
            (None, BTreeSet::new())
        };
        let settings = Shape::new(descriptor, package.schemas.get("settings").cloned())?;
        ensure!(
            public_settings(&settings.schema),
            "use secret slots for credentials"
        );
        let defaults = if package.defaults.is_null() {
            json!({})
        } else {
            package.defaults
        };
        ensure!(
            defaults.is_object()
                && public_settings(&defaults)
                && pin.secret_aliases.iter().all(|s| slug(s)),
            "invalid configuration defaults or alias"
        );
        let mut kinds = BTreeMap::new();
        for req in array(&m["requires"]) {
            kinds.insert(parse(&req["installation"])?, parse(&req["kind"])?);
        }
        ensure!(
            kinds.len() == manifest.requires.len()
                && manifest.requires.iter().all(|req| slug(&req.installation)),
            "invalid dependency alias"
        );
        let token =
            super::super::installation_config::service_credential(&root.join(pin.token_file))?;
        let channel = tonic::transport::Endpoint::from_shared(format!("http://{}", pin.endpoint))?
            .connect_timeout(std::time::Duration::from_secs(3))
            .connect_lazy();
        Ok(Self {
            manifest,
            console,
            descriptor_digest,
            settings_version,
            title: package.title,
            endpoint: pin.endpoint,
            digest: pin.sha256,
            aliases: pin.secret_aliases,
            token,
            channel,
            settings,
            slots,
            defaults,
            permissions,
            capabilities,
            actions,
            translations: package.translations,
            kinds,
        })
    }
}
impl Catalog {
    pub fn open(path: &Path) -> Result<Self> {
        let root = path.parent().context("missing catalog root")?;
        let config: Deployment = serde_json::from_slice(&read(path, 512 * 1024)?)
            .map_err(|_| anyhow::anyhow!("invalid deployment approval file"))?;
        let validator = schema()?;
        ensure!(
            config.installations.len() <= 128,
            "installation limit exceeded"
        );
        let mut approvals = BTreeMap::new();
        #[cfg(feature = "postgres")]
        let mut namespaces = BTreeSet::new();
        for item in config.installations {
            ensure!(
                wire::id::parse(&item.id).is_some() && (1..=16).contains(&item.releases.len()),
                "invalid installation or release list"
            );
            item.scope.wire()?;
            #[allow(unused_mut)]
            let mut releases = item
                .releases
                .into_iter()
                .map(|p| Release::load(root, p, &item.scope, &validator))
                .collect::<Result<Vec<_>>>()?;
            let mut versions = BTreeSet::new();
            ensure!(
                releases
                    .iter()
                    .all(|r| r.manifest.name == releases[0].manifest.name
                        && versions.insert(r.manifest.version.clone())),
                "release identity mismatch"
            );
            #[cfg(feature = "postgres")]
            let runtime = item
                .runtime
                .map(|c| super::runtime::Binding::new(c, root, &item.scope, &mut releases))
                .transpose()?;
            #[cfg(feature = "postgres")]
            if let Some(binding) = &runtime {
                ensure!(
                    namespaces.insert(binding.namespace.clone()),
                    "one private runtime namespace per installation"
                );
            }
            let entry = Installation {
                scope: item.scope,
                releases,
                #[cfg(feature = "postgres")]
                runtime,
            };
            ensure!(
                approvals.insert(item.id, entry).is_none(),
                "duplicate installation"
            );
        }
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(3))
            .build()?;
        Ok(Self { approvals, client })
    }
}
