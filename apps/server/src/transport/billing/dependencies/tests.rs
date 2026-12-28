use super::*;
use serde_json::json;
use std::fs;

const BILLING: &str = r#"
name: billing
version: 0.1.0
capabilities: [billing, metering, invoicing]
contracts: {billing: 1.0.0, metering: 1.0.0, invoicing: 1.0.0}
requires:
  - installation: payments
    kind: payment
    version: "*"
    contract: "^1"
    optional: true
    multiple: true
    capabilities: [checkout, portal, reconcile, cancel]
"#;
const PAYMENT: &str = "name: stripe\nkind: payment\nversion: 0.1.0\ncontracts: {payment: 1.0.0}\n";

fn fixture() -> (tempfile::TempDir, Value) {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    fs::write(dir.join("billing.yml"), BILLING).unwrap();
    fs::write(dir.join("payment.yml"), PAYMENT).unwrap();
    let provider = json!({"manifest":"payment.yml","sha256":hex::encode(Sha256::digest(PAYMENT)),"capabilities":["checkout","portal","reconcile","cancel"]});
    let config = json!({
        "billing":{"manifest":"billing.yml","sha256":hex::encode(Sha256::digest(BILLING))},
        "providers":{"stripe":provider,"secondary":provider}
    });
    (temp, config)
}
fn load(dir: &Path, config: &Value) -> anyhow::Result<Dependencies> {
    let file = dir.join("approved.yml");
    fs::write(&file, yaml_serde::to_string(config)?)?;
    Ok(Dependencies(Some(Arc::new(Approved::load(&file)?))))
}

#[test]
fn no_catalog_means_only_invoice_billing() {
    let deps = Dependencies::default();
    assert!(deps.validate("configure", &json!({"data":{"providers":[]}})));
    assert!(deps.validate("publish_offer", &json!({"data":{"payment":null}})));
    assert!(deps.validate("publish_offer", &json!({"data":{"id":"tariff"}})));
    assert!(!deps.permits("stripe"));
    assert_eq!(deps.aliases().count(), 0);
    assert!(!deps.validate("configure", &json!({"data":{"providers":["stripe"]}})));
    assert!(!deps.validate(
        "publish_offer",
        &json!({"data":{"payment":{"provider":"stripe"}}})
    ));
}

#[test]
fn configure_and_publish_only_accept_pinned_providers() {
    let (temp, config) = fixture();
    let deps = load(temp.path(), &config).unwrap();
    assert!(deps.permits("stripe"));
    assert_eq!(deps.aliases().collect::<Vec<_>>(), ["secondary", "stripe"]);
    assert!(!deps.permits("unapproved"));
    for providers in [json!([]), json!(["stripe"]), json!(["secondary", "stripe"])] {
        assert!(deps.validate("configure", &json!({"data":{"providers":providers}})));
    }
    for providers in [
        json!("stripe"),
        json!(["secondary", "other"]),
        json!(["stripe", "stripe"]),
        json!([null]),
        json!(["billing"]),
    ] {
        assert!(!deps.validate("configure", &json!({"data":{"providers":providers}})));
    }
    assert!(deps.validate(
        "publish_offer",
        &json!({"data":{"payment":{"provider":"secondary"}}})
    ));
    for payment in [
        json!({}),
        json!({"provider":"missing"}),
        json!({"provider":99}),
        json!("stripe"),
    ] {
        assert!(!deps.validate("publish_offer", &json!({"data":{"payment":payment}})));
    }
    assert!(deps.validate("snapshot", &json!({})));
}

#[test]
fn pins_and_contracts_checked_before_admission() {
    let (temp, mut config) = fixture();
    config["providers"]["secondary"]["capabilities"] = json!(["checkout"]);
    assert!(
        load(temp.path(), &config)
            .err()
            .unwrap()
            .to_string()
            .contains("requires capability")
    );
}

#[test]
fn altered_files_wrong_kind_missing_contract_and_unknown_keys_fail_closed() {
    let (dir, config) = fixture();
    let mut changed = config.clone();
    changed["providers"]["stripe"]["origin"] = json!("https://example.test");
    assert!(load(dir.path(), &changed).is_err());
    fs::write(dir.path().join("payment.yml"), format!("{PAYMENT}\n")).unwrap();
    assert!(load(dir.path(), &config).is_err());
    for manifest in [
        PAYMENT.replace("1.0.0", "2.0.0"),
        PAYMENT.replace("payment", "accounting"),
        "name: stripe\nkind: payment\nversion: 1.0.0\n".to_owned(),
    ] {
        fs::write(dir.path().join("payment.yml"), &manifest).unwrap();
        let mut config = config.clone();
        for provider in ["stripe", "secondary"] {
            config["providers"][provider]["sha256"] = json!(hex::encode(Sha256::digest(&manifest)));
        }
        assert!(load(dir.path(), &config).is_err());
    }
}

#[test]
fn delegated_names_are_single_permission_segments() {
    let (dir, config) = fixture();
    for invalid in [
        "",
        "other.actor",
        "a/b",
        "_test",
        "1",
        "Stripe",
        &"a".repeat(101),
    ] {
        let mut input = config.clone();
        input["providers"][invalid] = config["providers"]["stripe"].clone();
        assert!(load(dir.path(), &input).is_err());
    }
    let mut many = config.clone();
    for i in 0..MAX_PAYMENTS {
        many["providers"][format!("provider_{i}")] = config["providers"]["stripe"].clone();
    }
    assert!(load(dir.path(), &many).is_err());
    assert!(name("test-bank_eu1"));
}
