use std::{
    collections::BTreeSet,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};

use anyhow::{Context, ensure};
use prost::Message;
use prost_reflect::{DescriptorPool, DynamicMessage, Kind, MessageDescriptor, MethodDescriptor};
use prost_types::FileDescriptorSet;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const MAX_MANIFEST_BYTES: u64 = 32 * 1024;
const MAX_DESCRIPTOR_BYTES: u64 = 256 * 1024;
const PROJECT_ID: &str = "spitzli.cloud.v1.ProjectId";

mod dispatch;
pub(crate) mod schema;
pub use dispatch::{ConfiguredExtension, Dispatcher, project_tools_router};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtensionFiles {
    pub manifest: PathBuf,
    pub descriptors: PathBuf,
    pub provider_endpoint: Option<String>,
    pub provider_token_file: Option<PathBuf>,
    #[serde(default)]
    pub providers: Vec<ExtensionProviderFiles>,
    #[serde(default)]
    pub database_jobs: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExtensionProviderFiles {
    pub instance: String,
    pub endpoint: String,
    pub token_file: PathBuf,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReadExtension {
    namespace: String,
    saas: Option<bool>,
    descriptor_sha256: String,
    version: Option<String>,
    #[serde(default)]
    private: bool,
    pub(crate) rpc: String,
    pub(crate) permission: String,
    rest: String,
    websocket: String,
    mcp: String,
    configuration: Option<String>,
    cli: Option<CliContribution>,
    #[serde(default)]
    ui: Vec<UiContribution>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct CliContribution {
    command: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct UiContribution {
    slot: UiSlot,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    view: Option<ProjectView>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all(serialize = "camelCase"))]
struct ProjectView {
    version: u8,
    action_label: String,
    fields: Vec<ProjectViewField>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct ProjectViewField {
    field: String,
    label: String,
}

impl ProjectView {
    fn validate(&self, output: MessageDescriptor) -> anyhow::Result<()> {
        ensure!(
            self.version == 1
                && valid_ui_text(&self.action_label)
                && (1..=16).contains(&self.fields.len()),
            "invalid project tool view"
        );
        let mut names = BTreeSet::new();
        for field in &self.fields {
            ensure!(
                names.insert(field.field.as_str()) && valid_ui_text(&field.label),
                "invalid or duplicate project tool view field"
            );
            ensure!(
                output.fields().any(|output| {
                    output.json_name() == field.field
                        && !output.is_list()
                        && !output.is_map()
                        && !matches!(output.kind(), Kind::Message(_) | Kind::Bytes)
                }),
                "project tool view fields must name scalar Protobuf JSON response fields"
            );
        }
        Ok(())
    }
}

fn valid_ui_text(text: &str) -> bool {
    (1..=80).contains(&text.chars().count())
        && text.trim() == text
        && !text.chars().any(|character| {
            character.is_control()
                || matches!(character, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
enum UiSlot {
    InstallationSettings,
    ProjectTools,
}

pub struct ExtensionContract {
    declaration: ReadExtension,
    manifest_sha256: String,
    method: MethodDescriptor,
    configuration: Option<MessageDescriptor>,
}

impl ExtensionContract {
    pub fn supports_saas(&self) -> bool {
        self.declaration.saas == Some(true)
    }

    pub fn namespace(&self) -> &str {
        &self.declaration.namespace
    }

    pub fn validate_catalog<'a>(
        contracts: impl IntoIterator<Item = &'a Self>,
    ) -> anyhow::Result<()> {
        let mut namespaces = BTreeSet::new();
        let mut tools = BTreeSet::new();
        for contract in contracts {
            // Project and MCP discovery inspect each extension once per request.
            ensure!(
                namespaces.len() < 64,
                "configure at most 64 read extensions per listener"
            );

            ensure!(
                namespaces.insert(contract.namespace()),
                "duplicate extension namespace {}",
                contract.namespace()
            );
            // MCP flattens dots to underscores, so separate namespaces can still collide.
            ensure!(
                tools.insert(contract.declaration.mcp.as_str()),
                "duplicate extension MCP tool {}",
                contract.declaration.mcp
            );
        }
        Ok(())
    }

    pub fn rpc(&self) -> &str {
        &self.declaration.rpc
    }
    pub fn permission(&self) -> &str {
        &self.declaration.permission
    }

    pub fn configuration_message(
        &self,
        value: &serde_json::Value,
    ) -> anyhow::Result<DynamicMessage> {
        let descriptor = self
            .configuration
            .as_ref()
            .context("extension has no configuration descriptor")?;
        ensure!(
            value.is_object(),
            "extension configuration must be an object"
        );
        let raw = serde_json::to_vec(value)?;
        ensure!(raw.len() <= 4096, "extension configuration exceeds 4 KiB");
        let mut decoder = serde_json::Deserializer::from_slice(&raw);
        let message = DynamicMessage::deserialize(descriptor.clone(), &mut decoder)?;
        decoder.end()?;
        ensure!(
            message.encoded_len() <= 4096,
            "extension configuration exceeds 4 KiB"
        );
        Ok(message)
    }

    pub fn has_configuration(&self) -> bool {
        self.configuration.is_some()
    }

    pub fn settings_title(&self) -> Option<&str> {
        self.declaration
            .ui
            .iter()
            .filter(|ui| ui.slot == UiSlot::InstallationSettings)
            .map(|ui| ui.title.as_str())
            .next()
    }

    pub fn version(&self) -> String {
        self.declaration
            .version
            .as_deref()
            .unwrap_or("0.1.0")
            .to_owned()
    }

    fn project_tools_ui(&self) -> Option<&UiContribution> {
        self.declaration
            .ui
            .iter()
            .find(|contribution| contribution.slot == UiSlot::ProjectTools)
    }

    pub fn compatible_successor_of(&self, previous: &Self) -> anyhow::Result<()> {
        let next = &self.declaration;
        let old = &previous.declaration;
        ensure!(
            next.namespace == old.namespace
                && next.rpc == old.rpc
                && next.permission == old.permission
                && next.rest == old.rest
                && next.websocket == old.websocket
                && next.mcp == old.mcp
                && next.descriptor_sha256 == old.descriptor_sha256
                && next.private == old.private
                && next.saas == old.saas
                && next.configuration == old.configuration
                && next.cli == old.cli
                && next
                    .ui
                    .iter()
                    .map(|ui| (ui.slot, &ui.title))
                    .eq(old.ui.iter().map(|ui| (ui.slot, &ui.title))),
            "this upgrade requires the same descriptor, bindings and permission"
        );
        ensure!(
            next.version()? > old.version()?,
            "increment the extension version for an upgrade"
        );
        Ok(())
    }

    pub fn manifest_sha256(&self) -> &str {
        &self.manifest_sha256
    }

    pub fn reference(&self) -> anyhow::Result<serde_json::Value> {
        let mut reference = serde_json::json!({
            "version": self.declaration.version()?.to_string(),
            "namespace": self.declaration.namespace,
            "manifestSha256": self.manifest_sha256,
            "descriptorSha256": self.declaration.descriptor_sha256,
            "permission": self.permission(),
            "private": self.declaration.private,
            "rpc": self.rpc(),
            "rest": { "method": "GET", "path": self.declaration.rest },
            "websocket": self.declaration.websocket,
            "mcp": self.tool()?,
        });
        if let Some(configuration) = &self.configuration {
            reference["configuration"] = serde_json::json!({
                "message": configuration.full_name(),
                "schema": schema::configuration(configuration.clone())?,
            });
        }
        if let Some(cli) = &self.declaration.cli {
            reference["cli"] = serde_json::to_value(cli)?;
        }
        if !self.declaration.ui.is_empty() {
            reference["ui"] = serde_json::to_value(&self.declaration.ui)?;
        }
        Ok(reference)
    }

    fn tool(&self) -> anyhow::Result<rmcp::model::Tool> {
        schema::mcp_tool(
            &self.declaration.mcp,
            self.rpc(),
            self.method.input(),
            self.method.output(),
        )
    }
}

pub fn validate(manifest: &Path, descriptors: &Path) -> anyhow::Result<ExtensionContract> {
    let manifest = read_bounded(manifest, MAX_MANIFEST_BYTES)?;
    let bytes = read_bounded(descriptors, MAX_DESCRIPTOR_BYTES)?;
    let extension: ReadExtension = yaml_serde::from_slice(&manifest)?;
    extension.version()?;
    extension.validate_bindings()?;
    ensure!(
        format!("{:x}", Sha256::digest(&bytes)) == extension.descriptor_sha256,
        "extension descriptor checksum does not match the manifest"
    );

    let files = FileDescriptorSet::decode(bytes.as_slice())?;
    let core = DescriptorPool::decode(wire::DESCRIPTORS)?;
    ensure!(!files.file.is_empty(), "extension descriptor set is empty");
    for file in &files.file {
        ensure!(
            file.package() == extension.namespace && file.syntax() == "proto3",
            "extension descriptor files must use proto3 in the declared namespace"
        );
        ensure!(
            core.get_file_by_name(file.name()).is_none(),
            "extension descriptor cannot replace a Core contract file"
        );
    }

    let mut pool = core;
    pool.add_file_descriptor_set(files)?;
    let method = extension.validate_method(&pool)?;
    let configuration = extension
        .configuration
        .as_ref()
        .map(|name| -> anyhow::Result<_> {
            let message = pool
                .get_message_by_name(name)
                .context("missing extension configuration descriptor")?;
            ensure!(
                message.parent_file().package_name() == extension.namespace,
                "configuration must belong to the extension namespace"
            );
            extension.validate_message_types([message.clone()])?;
            schema::configuration(message.clone())?;
            Ok(message)
        })
        .transpose()?;
    let mut slots = BTreeSet::new();
    for contribution in &extension.ui {
        ensure!(
            slots.insert(contribution.slot)
                && (1..=80).contains(&contribution.title.chars().count())
                && !contribution.title.chars().any(char::is_control),
            "invalid or duplicate extension UI slot"
        );
        ensure!(
            contribution.slot != UiSlot::InstallationSettings || configuration.is_some(),
            "installation settings UI requires a configuration descriptor"
        );
        if let Some(view) = &contribution.view {
            ensure!(
                contribution.slot == UiSlot::ProjectTools,
                "a view requires a project tools slot"
            );
            view.validate(method.output())?;
        }
    }
    Ok(ExtensionContract {
        declaration: extension,
        manifest_sha256: format!("{:x}", Sha256::digest(manifest)),
        method,
        configuration,
    })
}

impl ReadExtension {
    fn version(&self) -> anyhow::Result<semver::Version> {
        semver::Version::parse(self.version.as_deref().unwrap_or("0.1.0"))
            .context("invalid extension version")
    }
    fn validate_bindings(&self) -> anyhow::Result<()> {
        let (package, version) = self.namespace.rsplit_once('.').unwrap_or_default();
        ensure!(
            self.namespace.len() <= 100
                && !package.is_empty()
                && package.split('.').all(identifier)
                && ![
                    "spitzli.cloud",
                    "spitzli.iam",
                    "spitzli.provider",
                    "spitzli.plugin"
                ]
                .iter()
                .any(|reserved| {
                    package == *reserved
                        || package
                            .strip_prefix(reserved)
                            .is_some_and(|suffix| suffix.starts_with('.'))
                })
                && version.strip_prefix('v').is_some_and(|version| {
                    version
                        .as_bytes()
                        .first()
                        .is_some_and(|digit| (b'1'..=b'9').contains(digit))
                        && version.bytes().all(|digit| digit.is_ascii_digit())
                }),
            "extension must declare a versioned package outside the reserved Core namespaces"
        );
        if let Some(cli) = &self.cli {
            ensure!(
                (1..=48).contains(&cli.command.len())
                    && cli.command.as_bytes()[0].is_ascii_lowercase()
                    && cli
                        .command
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-'),
                "invalid extension CLI command"
            );
        }
        let scoped =
            |name: &str, prefix: String| name.strip_prefix(&prefix).is_some_and(identifier);
        let action = self.permission.strip_suffix(".read").unwrap_or_default();
        ensure!(
            scoped(action, format!("{}.", self.namespace)),
            "extension permission must declare a namespaced read action"
        );
        ensure!(
            scoped(
                &self.rest,
                format!("/v1/projects/{{project_id}}/extensions/{}/", self.namespace)
            ),
            "extension REST binding must name a project route in its namespace"
        );
        ensure!(
            scoped(&self.websocket, format!("{}.", self.namespace)),
            "extension WebSocket binding must use its namespace"
        );
        ensure!(
            scoped(&self.mcp, format!("{}_", self.namespace.replace('.', "_"))),
            "extension MCP binding must use its namespace"
        );
        ensure!(
            self.websocket != wire::WATCH_SOCKET
                && !matches!(
                    self.websocket.as_str(),
                    "operations.v1.cancel"
                        | crate::application::workload_logs::FOLLOW
                        | crate::application::workload_logs::CANCEL
                )
                && wire::BINDINGS.iter().all(|binding| {
                    self.websocket != binding.socket
                        && self.mcp != binding.tool
                        && self.rest != binding.path
                }),
            "extension binding collides with a Core operation"
        );
        Ok(())
    }

    fn validate_method(&self, pool: &DescriptorPool) -> anyhow::Result<MethodDescriptor> {
        let mut services = pool
            .services()
            .filter(|service| service.package_name() == self.namespace);
        let service = services
            .next()
            .context("missing extension service descriptor")?;
        ensure!(
            services.next().is_none(),
            "a read extension must declare one service"
        );
        let mut methods = service.methods();
        let method = methods.next().context("missing extension RPC descriptor")?;
        ensure!(
            methods.next().is_none(),
            "a read extension must declare one RPC"
        );
        ensure!(
            self.rpc == format!("/{}/{}", service.full_name(), method.name()),
            "extension gRPC binding does not match the declared RPC"
        );
        ensure!(
            protobuf_identifier(service.name()) && protobuf_identifier(method.name()),
            "extension gRPC binding requires literal Protobuf identifiers"
        );
        ensure!(
            !method.is_client_streaming() && !method.is_server_streaming(),
            "the read extension RPC must be unary"
        );
        let input = method.input();
        let project = input
            .get_field_by_name("project")
            .context("extension input must contain a project field")?;
        ensure!(
            input
                .full_name()
                .starts_with(&format!("{}.", self.namespace))
                && project.cardinality() == prost_reflect::Cardinality::Optional
                && matches!(project.kind(), Kind::Message(message) if message.full_name() == PROJECT_ID),
            "extension project field must be a single Core ProjectId"
        );
        ensure!(
            method
                .output()
                .full_name()
                .starts_with(&format!("{}.", self.namespace)),
            "extension response must be a message in its namespace"
        );
        self.validate_message_types([input, method.output()])?;
        Ok(method)
    }

    fn validate_message_types<const N: usize>(
        &self,
        roots: [MessageDescriptor; N],
    ) -> anyhow::Result<()> {
        let mut pending = Vec::from(roots);
        let mut visited = BTreeSet::new();
        while let Some(message) = pending.pop() {
            if !visited.insert(message.full_name().to_owned()) {
                continue;
            }
            ensure!(
                message.parent_file().package_name() == self.namespace
                    || message.full_name() == PROJECT_ID,
                "extension message dependency is outside its contract: {}",
                message.full_name()
            );
            for field in message.fields() {
                match field.kind() {
                    Kind::Message(child) => pending.push(child),
                    Kind::Bytes => anyhow::bail!(
                        "extension field {} must use a typed value",
                        field.full_name()
                    ),
                    _ => {}
                }
            }
        }
        Ok(())
    }
}

fn identifier(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value.as_bytes()[0].is_ascii_lowercase()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

fn protobuf_identifier(value: &str) -> bool {
    value
        .as_bytes()
        .first()
        .is_some_and(|byte| byte.is_ascii_alphabetic() || *byte == b'_')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

fn read_bounded(path: &Path, limit: u64) -> anyhow::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)
        .with_context(|| format!("open {}", path.display()))?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= limit,
        "extension file exceeds {limit} bytes"
    );
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MANIFEST: &str = include_str!("../../../examples/m5-project-status/manifest.yml");

    #[test]
    fn project_view_requires_distinct_scalar_json_fields() {
        let extension: ReadExtension = yaml_serde::from_str(MANIFEST).unwrap();
        let mut view = extension.ui.into_iter().find_map(|slot| slot.view).unwrap();
        let pool = DescriptorPool::decode(wire::DESCRIPTORS).unwrap();
        let app = pool.get_message_by_name("spitzli.cloud.v1.App").unwrap();

        view.fields[0].field = "observedGeneration".into();
        view.validate(app.clone()).unwrap();
        view.fields.push(view.fields[0].clone());
        assert!(view.validate(app.clone()).is_err());
        view.fields.pop();

        for invalid in ["observed_generation", "id", "missing"] {
            view.fields[0].field = invalid.into();
            assert!(view.validate(app.clone()).is_err(), "{invalid}");
        }
        view.fields[0].field = "name".into();
        view.version = 2;
        assert!(view.validate(app).is_err());
    }

    #[test]
    fn catalog_rejects_duplicate_namespaces_and_flattened_tools() {
        let pool = DescriptorPool::decode(wire::DESCRIPTORS).unwrap();
        let method = pool.services().next().unwrap().methods().next().unwrap();
        let make = |namespace: &str| {
            let mut declaration: ReadExtension = yaml_serde::from_str(MANIFEST).unwrap();
            declaration.namespace = namespace.into();
            ExtensionContract {
                declaration,
                method: method.clone(),
                manifest_sha256: "a".repeat(64),
                configuration: None,
            }
        };
        let first = make("example.projectstatus.v1");
        let second = make("example.projectstatus.v1");
        assert!(ExtensionContract::validate_catalog([&first, &second]).is_err());
        let mut other = make("other.status.v1");
        assert!(ExtensionContract::validate_catalog([&first, &other]).is_err());
        other.declaration.mcp = "other_status_v1_status".into();
        ExtensionContract::validate_catalog([&first, &other]).unwrap();
    }

    #[test]
    fn public_grpc_names_are_literal_route_segments() {
        assert!(protobuf_identifier("ProjectStatus"));
        assert!(protobuf_identifier("GetStatus"));
        for invalid in ["", "{*rest}", "Get/Status", "Get.Status"] {
            assert!(!protobuf_identifier(invalid));
        }
    }

    #[test]
    fn extension_cannot_reuse_a_core_permission() {
        let mut extension: ReadExtension = yaml_serde::from_str(MANIFEST).unwrap();
        extension.validate_bindings().unwrap();
        extension.permission = "apps.read".into();
        assert!(
            extension
                .validate_bindings()
                .unwrap_err()
                .to_string()
                .contains("permission")
        );
    }

    #[test]
    fn extension_cannot_reuse_the_core_watch_binding() {
        let mut extension: ReadExtension = yaml_serde::from_str(MANIFEST).unwrap();
        extension.namespace = "operations.v1".into();
        extension.permission = "operations.v1.status.read".into();
        extension.rest = "/v1/projects/{project_id}/extensions/operations.v1/status".into();
        extension.mcp = "operations_v1_status".into();
        extension.websocket = wire::WATCH_SOCKET.into();
        assert!(
            extension
                .validate_bindings()
                .unwrap_err()
                .to_string()
                .contains("collides")
        );
    }
}
