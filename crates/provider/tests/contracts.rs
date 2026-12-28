//! Check the compiled transport, registry and manifest agreement in CI.
use prost::Message;
use prost_types::FileDescriptorSet;
use provider::registry::{PluginKind, PluginManifest};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const SCHEMA: &str =
    include_str!("../../../contracts/spitzli/plugin/manifest/v1/plugin.schema.json");

#[test]
fn registry_kinds_and_private_rpc_contracts_agree() {
    let schema: Value = serde_json::from_str(SCHEMA).unwrap();
    let kinds: BTreeSet<_> = schema
        .pointer("/$defs/backendKind/enum")
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .map(|k| k.as_str().unwrap())
        .collect();
    for kind in &kinds {
        let k: PluginKind = serde_json::from_value(Value::String(kind.to_string())).unwrap();
        let manifest: PluginManifest = yaml_serde::from_str(&format!(
            "name: example\nkind: {kind}\nversion: 0.1.0\ncontracts: {{{kind}: 1.0.0}}\n"
        ))
        .unwrap();
        assert!(manifest.provides(k));
        assert_eq!(manifest.contracts[&k].major, 1);
    }
    let descriptors = FileDescriptorSet::decode(wire::PLUGIN_DESCRIPTORS).unwrap();
    let public = FileDescriptorSet::decode(wire::DESCRIPTORS).unwrap();
    let expected: BTreeSet<&str> = [
        "database",
        "accounting",
        "tax",
        "support",
        "mail",
        "notification",
        "backup",
        "git",
        "build",
        "container_registry",
        "observability",
        "secrets",
        "pubsub",
        "stream",
        "registrar",
        "certificate",
        "network",
        "ai",
        "cache",
        "queue",
    ]
    .into_iter()
    .collect();
    let mut found = BTreeSet::new();
    let mut requests = BTreeMap::new();
    for file in &descriptors.file {
        for msg in &file.message_type {
            requests.insert(format!(".{}.{}", file.package(), msg.name()), msg);
        }
    }
    for file in &descriptors.file {
        let Some(kind) = file
            .package()
            .strip_prefix("spitzli.provider.")
            .and_then(|v| v.strip_suffix(".v1"))
        else {
            continue;
        };
        if file.service.is_empty() {
            continue;
        }
        assert!(kinds.contains(kind), "unknown service kind {kind}");
        if !expected.contains(kind) {
            continue;
        }
        assert!(
            !public.file.iter().any(|f| f.package() == file.package()),
            "private provider leaked into public descriptor"
        );
        found.insert(kind);
        for svc in &file.service {
            assert!(!svc.method.is_empty());
            for rpc in &svc.method {
                let input = rpc.input_type();
                assert!(!rpc.output_type().starts_with(".google.protobuf."));
                if input.starts_with(".spitzli.provider.runtime.v1.") {
                    assert!(matches!(
                        input,
                        ".spitzli.provider.runtime.v1.Call"
                            | ".spitzli.provider.runtime.v1.Lookup"
                            | ".spitzli.provider.runtime.v1.OperationQuery"
                    ));
                } else {
                    let first = &requests[input].field[0];
                    assert_eq!(first.number(), 1);
                    assert!(
                        matches!(
                            first.type_name(),
                            ".spitzli.provider.runtime.v1.Call"
                                | ".spitzli.provider.runtime.v1.Change"
                        ),
                        "{input} lacks a bound call"
                    );
                }
            }
        }
    }
    assert_eq!(found, expected);
    assert!(
        descriptors
            .file
            .iter()
            .any(|f| f.package() == "spitzli.plugin.control.v1"
                && f.service.iter().any(|s| s.name() == "OperatorGateway"))
    );
}

#[test]
fn discovery_never_expands_a_grant_and_rejects_contract_drift() {
    use provider::registry::PluginInstallation;
    use wire::providers::runtime::v1::ProviderInfo;
    let plugin: PluginInstallation = PluginInstallation {
        manifest: yaml_serde::from_str(
            "name: accounting\nkind: accounting\nversion: 0.4.0\ncontracts: {accounting: 1.0.2}",
        )
        .unwrap(),
        capabilities: BTreeSet::from(["post".into()]),
        bindings: BTreeMap::new(),
    };
    let mut info = ProviderInfo {
        contract_version: "1.0.2".into(),
        capabilities: vec!["post".into(), "reconcile".into()],
        regions: vec!["de".into()],
    };
    plugin
        .verify_inspection(PluginKind::Accounting, &info)
        .unwrap();
    assert!(!plugin.capabilities.contains("reconcile"));
    assert!(plugin.verify_inspection(PluginKind::Tax, &info).is_err());
    info.contract_version = "1.0.3".into();
    assert!(
        plugin
            .verify_inspection(PluginKind::Accounting, &info)
            .is_err()
    );
    info.contract_version = "1.0.2".into();
    info.capabilities = vec!["post".into(), "post".into()];
    assert!(
        plugin
            .verify_inspection(PluginKind::Accounting, &info)
            .is_err()
    );
    info.capabilities.clear();
    assert!(
        plugin
            .verify_inspection(PluginKind::Accounting, &info)
            .is_err()
    );
}
