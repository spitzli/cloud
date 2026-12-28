use super::*;
use wire::plugin_control::DependencyBinding;

const BILLING: &str = r#"
kind: billing
version: 0.1.0
requires:
  - installation: payments
    kind: payment
    version: "*"
    contract: ^1.0
    multiple: true
    capabilities: [checkout, session.read]
  - installation: accounting
    kind: accounting
    version: ^2
    optional: true"#;
const PAYMENT: &str = "kind: payment\nversion: 0.1.1\ncontracts: {payment: 1.0.2}";
const SKILLS: &[&str] = &["checkout", "session.read"];

fn installation(manifest: &str, capabilities: &[&str]) -> PluginInstallation<DependencyTargets> {
    PluginInstallation {
        manifest: yaml_serde::from_str(&format!("name: example\n{manifest}")).unwrap(),
        capabilities: capabilities.iter().map(|name| (*name).into()).collect(),
        bindings: BTreeMap::new(),
    }
}

fn graph() -> BTreeMap<String, PluginInstallation<DependencyTargets>> {
    let mut entry = installation(BILLING, &[]);
    entry.bindings = yaml_serde::from_str("payments: ['21','20']").unwrap();
    BTreeMap::from([
        ("billing".into(), entry),
        ("20".into(), installation(PAYMENT, SKILLS)),
        ("21".into(), installation(PAYMENT, SKILLS)),
        // A provider with an optional alias as its name must never be auto-selected.
        (
            "accounting".into(),
            installation("kind: accounting\nversion: 2.0.0", &[]),
        ),
    ])
}

#[test]
fn explicit_bindings_preserve_order_and_do_not_implicitly_enable_optional_slots() {
    let mut entries = graph();
    let routes = resolve_selected_dependencies(&entries, ["billing"]).unwrap();
    assert_eq!(routes["billing"]["payments"], ["21", "20"]);
    assert!(routes["billing"]["accounting"].is_empty());
    assert!(!routes.contains_key("accounting"));
    entries
        .get_mut("billing")
        .unwrap()
        .bindings
        .insert("accounting".into(), "accounting".into());
    let resolved = resolve_selected_dependencies(&entries, ["billing"]).unwrap();
    assert_eq!(resolved["billing"]["accounting"], ["accounting"]);
    entries.remove("accounting");
    assert!(validate_selected_dependencies(&entries, ["billing"]).is_err());
}

#[test]
fn control_plane_repeated_aliases_are_grouped_without_loosening_cardinality() {
    let link = |alias: &str, target: &str| DependencyBinding {
        requirement: alias.into(),
        installation_id: target.into(),
    };
    let mut entries = graph();
    entries.get_mut("billing").unwrap().bindings =
        dependency_bindings(&[link("payments", "20"), link("payments", "21")]).unwrap();
    assert_eq!(
        resolve_selected_dependencies(&entries, ["billing"]).unwrap()["billing"]["payments"],
        ["20", "21"]
    );
    assert!(dependency_bindings(&[link("payments", "001")]).is_err());
    for bindings in [
        "{}",
        "payments: []",
        "payments: ['20','20']",
        "payments: ['20','missing']",
        "payments: ['20']\nother: '21'",
        "payments: '20'\naccounting: [accounting,duplicate]",
    ] {
        entries.get_mut("billing").unwrap().bindings = yaml_serde::from_str(bindings).unwrap();
        assert!(
            validate_selected_dependencies(&entries, ["billing"]).is_err(),
            "{bindings}"
        );
    }
}

#[test]
fn contract_feature_and_cycle_validation_apply_to_every_bound_provider() {
    for (provider, reason) in [
        (
            installation("kind: payment\nversion: 1.0.0", SKILLS),
            "contract",
        ),
        (
            installation(
                "kind: payment\nversion: 1.0.0\ncontracts: {payment: 2.0.0}",
                SKILLS,
            ),
            "contract",
        ),
        (installation(PAYMENT, &["checkout"]), "session.read"),
        (
            installation(
                &format!(
                    "{PAYMENT}\nrequires: [{{installation: billing, kind: billing, version: '*'}}]"
                ),
                SKILLS,
            ),
            "cycle",
        ),
    ] {
        let mut entries = graph();
        entries.insert("20".into(), provider);
        let error = validate_selected_dependencies(&entries, ["billing"]).unwrap_err();
        assert!(error.to_string().contains(reason), "{error}");
    }
}

#[test]
fn invalid_features_and_contracts_are_rejected_at_deserialization() {
    for body in [
        BILLING.replace("session.read", "checkout"),
        BILLING.replace("session.read", "broken..name"),
        BILLING.replace("^1.0", "invalid"),
        PAYMENT.replace("payment:", "billing:"),
        PAYMENT.replace("1.0.2", "^1.0.2"),
    ] {
        assert!(yaml_serde::from_str::<PluginManifest>(&format!("name: example\n{body}")).is_err());
    }
}
