use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    fmt::Write as _,
    fs,
    path::PathBuf,
};

use prost::Message;
use prost_types::FileDescriptorSet;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    version: String,
    #[serde(rename = "mcpVersion")]
    mcp_version: String,
    #[serde(rename = "websocketProtocol")]
    websocket_protocol: String,
    methods: Vec<Binding>,
    watch: Watch,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Watch {
    method: String,
    replay: String,
    socket: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    method: String,
    action: String,
    socket: String,
    tool: String,
    key: bool,
    description: String,
    example: serde_json::Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HttpConfig {
    #[serde(rename = "type")]
    kind: String,
    config_version: u32,
    http: Http,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Http {
    rules: Vec<HttpRule>,
}

#[derive(Deserialize)]
struct HttpRule {
    selector: String,
    body: Option<String>,
    #[serde(flatten)]
    patterns: BTreeMap<String, String>,
}

impl HttpRule {
    fn route(&self) -> Result<(String, String, bool), Box<dyn std::error::Error>> {
        let (verb, pattern) = self
            .patterns
            .first_key_value()
            .ok_or("missing HTTP binding")?;
        assert_eq!(
            self.patterns.len(),
            1,
            "one HTTP binding required for {}",
            self.selector
        );
        assert!(
            matches!(verb.as_str(), "get" | "post" | "put" | "delete"),
            "unsupported HTTP verb for {}",
            self.selector
        );
        let has_body = matches!(verb.as_str(), "post" | "put");
        assert_eq!(
            self.body.as_deref(),
            has_body.then_some("*"),
            "unsupported HTTP body for {}",
            self.selector
        );

        let mut path = String::new();
        let mut fields = BTreeSet::new();
        for segment in pattern
            .strip_prefix('/')
            .ok_or("HTTP binding requires an absolute path")?
            .split('/')
        {
            path.push('/');
            if let Some(field) = segment
                .strip_prefix('{')
                .and_then(|field| field.strip_suffix(".value}"))
            {
                assert!(
                    field.starts_with(|c: char| c.is_ascii_lowercase())
                        && field
                            .bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
                        && fields.insert(field),
                    "invalid or duplicate HTTP ID path parameter for {}",
                    self.selector
                );
                // The public path carries the value of the Protobuf ID wrapper.
                path.push('{');
                path.push_str(field);
                path.push('}');
            } else {
                assert!(
                    !segment.is_empty()
                        && segment
                            .bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
                    "unsupported HTTP path segment for {}",
                    self.selector
                );
                path.push_str(segment);
            }
        }
        assert!(
            fields.contains("project"),
            "HTTP route requires a project ID for {}",
            self.selector
        );
        Ok((verb.to_ascii_uppercase(), path, has_body))
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let source = "../../contracts";
    println!("cargo:rerun-if-changed={source}");
    let out = PathBuf::from(env::var("OUT_DIR")?);
    let descriptor = out.join("contracts.bin");
    let mut prost = tonic_prost_build::Config::new();
    prost.protoc_executable(protoc_bin_vendored::protoc_bin_path()?);
    tonic_prost_build::configure()
        .file_descriptor_set_path(&descriptor)
        .compile_with_config(
            prost,
            &[
                format!("{source}/spitzli/cloud/v1/cloud.proto"),
                format!("{source}/spitzli/iam/v1/iam.proto"),
                format!("{source}/spitzli/provider/hosting/v1/hosting.proto"),
            ],
            &[source.to_owned()],
        )?;
    let bytes = fs::read(descriptor)?;
    pbjson_build::Builder::new()
        .register_descriptors(&bytes)?
        .build(&[".spitzli.cloud.v1", ".spitzli.provider.hosting.v1"])?;

    // Keep the private identity contract out of the public Cloud descriptor
    // and binding catalog.
    let mut identity_prost = tonic_prost_build::Config::new();
    identity_prost.protoc_executable(protoc_bin_vendored::protoc_bin_path()?);
    tonic_prost_build::configure()
        .file_descriptor_set_path(out.join("identity_provider.bin"))
        .include_file("identity_modules.rs")
        .compile_with_config(
            identity_prost,
            &[
                format!("{source}/spitzli/provider/identity/v1/identity.proto"),
                format!("{source}/spitzli/provider/common/v1/common.proto"),
            ],
            &[source.to_owned()],
        )?;

    let mut plugin_prost = tonic_prost_build::Config::new();
    plugin_prost.protoc_executable(protoc_bin_vendored::protoc_bin_path()?);
    tonic_prost_build::configure()
        .include_file("plugin_modules.rs")
        .file_descriptor_set_path(out.join("plugin_contracts.bin"))
        .extern_path(".spitzli.provider.common.v1", "crate::provider_common")
        .compile_with_config(
            plugin_prost,
            &[
                format!("{source}/spitzli/provider/queue/v1/publisher.proto"),
                format!("{source}/spitzli/provider/runtime/v1/runtime.proto"),
                format!("{source}/spitzli/provider/database/v1/database.proto"),
                format!("{source}/spitzli/provider/accounting/v1/accounting.proto"),
                format!("{source}/spitzli/provider/tax/v1/tax.proto"),
                format!("{source}/spitzli/provider/support/v1/support.proto"),
                format!("{source}/spitzli/provider/mail/v1/mail.proto"),
                format!("{source}/spitzli/provider/notification/v1/notification.proto"),
                format!("{source}/spitzli/provider/backup/v1/backup.proto"),
                format!("{source}/spitzli/provider/git/v1/git.proto"),
                format!("{source}/spitzli/provider/build/v1/build.proto"),
                format!("{source}/spitzli/provider/container_registry/v1/container_registry.proto"),
                format!("{source}/spitzli/provider/observability/v1/observability.proto"),
                format!("{source}/spitzli/provider/secrets/v1/secrets.proto"),
                format!("{source}/spitzli/provider/pubsub/v1/pubsub.proto"),
                format!("{source}/spitzli/provider/stream/v1/stream.proto"),
                format!("{source}/spitzli/provider/registrar/v1/registrar.proto"),
                format!("{source}/spitzli/provider/certificate/v1/certificate.proto"),
                format!("{source}/spitzli/provider/network/v1/network.proto"),
                format!("{source}/spitzli/provider/ai/v1/ai.proto"),
                format!("{source}/spitzli/provider/cache/v1/cache.proto"),
                format!("{source}/spitzli/provider/vm/v1/vm.proto"),
                format!("{source}/spitzli/provider/cluster/v1/cluster.proto"),
                format!("{source}/spitzli/provider/dns/v1/dns.proto"),
                format!("{source}/spitzli/provider/bucket/v1/bucket.proto"),
                format!("{source}/spitzli/plugin/events/v1/events.proto"),
                format!("{source}/spitzli/plugin/control/v1/gateway.proto"),
            ],
            &[source.to_owned()],
        )?;

    let path = format!("{source}/bindings.json");
    let catalog: Catalog = serde_json::from_slice(&fs::read(path)?)?;
    let http: HttpConfig = serde_json::from_slice(&fs::read(format!("{source}/http.json"))?)?;
    assert_eq!(http.kind, "google.api.Service");
    assert_eq!(http.config_version, 3);
    let mut http_rules = BTreeMap::new();
    for rule in http.http.rules {
        let method = rule
            .selector
            .strip_prefix("spitzli.cloud.v1.")
            .ok_or("expected a Cloud HTTP selector")?;
        assert!(
            http_rules
                .insert(method.to_owned(), rule.route()?)
                .is_none(),
            "duplicate HTTP selector {method}"
        );
    }
    let descriptors = FileDescriptorSet::decode(bytes.as_slice())?;
    let mut methods = std::collections::BTreeMap::new();
    for file in &descriptors.file {
        if file.package() == "spitzli.cloud.v1" {
            for service in &file.service {
                for method in &service.method {
                    methods.insert(format!("{}.{}", service.name(), method.name()), method);
                }
            }
        }
    }
    let watch = methods
        .remove(&catalog.watch.method)
        .ok_or("missing watch RPC")?;
    let replay = methods
        .get(&catalog.watch.replay)
        .ok_or("missing replay RPC")?;
    assert!(watch.server_streaming() && !watch.client_streaming());
    assert_eq!(watch.input_type(), replay.input_type());
    let mut routes = BTreeSet::new();
    let mut sockets = BTreeSet::from([catalog.watch.socket.as_str()]);
    let mut tools = BTreeSet::new();
    let mut variants = String::new();
    let mut bindings = String::new();
    for binding in &catalog.methods {
        let method = methods
            .remove(&binding.method)
            .ok_or("duplicate or unknown public RPC")?;
        let (http, path, http_body) = http_rules
            .remove(&binding.method)
            .ok_or("missing HTTP binding")?;
        assert!(!method.server_streaming() && !method.client_streaming());
        assert!(routes.insert((http.clone(), path.clone())));
        assert!(sockets.insert(binding.socket.as_str()));
        assert!(tools.insert(binding.tool.clone()));
        assert!(!binding.description.trim().is_empty() && !binding.action.is_empty());
        assert!(
            binding.example.is_object(),
            "examples must contain named fields"
        );
        let variant = method.name();
        let _ = writeln!(variants, "{variant},");
        let Binding {
            method,
            action,
            socket,
            tool,
            key,
            description,
            ..
        } = binding;
        let _ = writeln!(
            bindings,
            "Binding {{ method: Method::{variant}, rpc: {method:?}, action: {action:?}, http: {http:?}, path: {path:?}, http_body: {http_body}, socket: {socket:?}, tool: {tool:?}, key: {key}, description: {description:?} }},"
        );
    }
    assert!(methods.is_empty(), "every public RPC must be bound");
    assert!(
        http_rules.is_empty(),
        "every HTTP binding must match a public unary RPC"
    );
    fs::write(
        out.join("bindings.rs"),
        format!(
            "#[derive(Debug, Clone, Copy, PartialEq, Eq)]\npub enum Method {{ {variants} }}\n\
         pub const BINDINGS: &[Binding] = &[{bindings}];\n\
         pub const VERSION: &str = {:?};\npub const MCP_VERSION: &str = {:?};\n\
         pub const WEBSOCKET_PROTOCOL: &str = {:?};\npub const WATCH_SOCKET: &str = {:?};",
            catalog.version, catalog.mcp_version, catalog.websocket_protocol, catalog.watch.socket
        ),
    )?;
    Ok(())
}
