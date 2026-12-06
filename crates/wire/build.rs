use std::{collections::BTreeSet, env, fs, path::PathBuf};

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
    http: String,
    path: String,
    socket: String,
    tool: String,
    key: bool,
    description: String,
    example: serde_json::Value,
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
                format!("{source}/spitzli/provider/v1/fixture.proto"),
            ],
            &[source.to_owned()],
        )?;
    let bytes = fs::read(descriptor)?;
    pbjson_build::Builder::new()
        .register_descriptors(&bytes)?
        .build(&[".spitzli.cloud.v1", ".spitzli.provider.v1"])?;

    let path = format!("{source}/bindings.json");
    let catalog: Catalog = serde_json::from_slice(&fs::read(path)?)?;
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
        assert!(!method.server_streaming() && !method.client_streaming());
        assert!(routes.insert((&binding.http, &binding.path)));
        assert!(sockets.insert(binding.socket.as_str()));
        assert!(tools.insert(binding.tool.clone()));
        assert!(!binding.description.trim().is_empty() && !binding.action.is_empty());
        assert!(
            binding.example.is_object(),
            "examples must contain named fields"
        );
        variants.push_str(&format!("{},\n", method.name()));
    }
    assert!(methods.is_empty(), "every public RPC must be bound");
    for binding in &catalog.methods {
        let (_, variant) = binding
            .method
            .split_once('.')
            .ok_or("RPC must have a service")?;
        let Binding {
            method,
            action,
            http,
            path,
            socket,
            tool,
            key,
            description,
            ..
        } = binding;
        bindings.push_str(&format!("Binding {{ method: Method::{variant}, rpc: {method:?}, action: {action:?}, http: {http:?}, path: {path:?}, socket: {socket:?}, tool: {tool:?}, key: {key}, description: {description:?} }},\n"));
    }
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
