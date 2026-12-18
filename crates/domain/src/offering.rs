//! Versioned offering specification (ADR 0009). Core validates and stores it;
//! a runner may deserialize the same types. Derivations run only in Core.
use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const SCHEMA_VERSION: u32 = 1;
pub const MAX_DELETE_GRACE_SECONDS: i32 = 2_592_000;

/// The Tabularis database viewer (ADR 0010). Never part of a SaaS-mode offering.
pub const DATABASE_VIEWER: &str = "database-viewer";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct OfferingSpec {
    pub schema: u32,
    pub fields: Vec<Field>,
    #[serde(default)]
    pub generated: Vec<Generated>,
    #[serde(default)]
    pub derived: Vec<Derived>,
    pub deploy: Deploy,
    pub target: Target,
    #[serde(default)]
    pub tools: Vec<Tool>,
    #[serde(default)]
    pub branding: Branding,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lifecycle: Option<Lifecycle>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Lifecycle {
    /// Whole seconds before teardown. Installation bounds apply at submission.
    pub delete_grace: i32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Field {
    pub id: String,
    /// Customer-visible display text. Bindings and submissions always use the ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(rename = "type")]
    pub kind: FieldType,
    #[serde(default)]
    pub secret: bool,
    pub edit: Vec<EditRole>,
    #[serde(default)]
    pub reveal: Reveal,
    #[serde(default)]
    pub operator: OperatorAccess,
    pub target: EnvTarget,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FieldType {
    Uuid,
    Text,
    Url,
    Email,
    Bool,
    Int,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum EditRole {
    OrgAdmin,
    Operator,
    OperatorWithReason,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Reveal {
    #[default]
    None,
    OrgAdmin,
    OrgAdminOnce,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OperatorAccess {
    #[default]
    None,
    RevealWithReason,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Generated {
    pub id: String,
    /// Customer-visible display text. Bindings and submissions always use the ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub kind: GeneratedKind,
    #[serde(default)]
    pub reveal: Reveal,
    #[serde(default)]
    pub operator: OperatorAccess,
    pub deliver: Delivery,
}

/// `password(n)`: `n` characters from a 62-symbol alphabet.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(try_from = "String", into = "String")]
pub enum GeneratedKind {
    Password(u8),
}

/// `bcrypt(cost) -> env.X`, `sha256 -> env.X` or `plain -> env.X`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(try_from = "String", into = "String")]
pub struct Delivery {
    pub derive: Option<Derivation>,
    pub target: EnvTarget,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(try_from = "String", into = "String")]
pub enum Derivation {
    Bcrypt(u32),
    Sha256,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Derived {
    pub target: EnvTarget,
    pub value: String,
    #[serde(default)]
    pub derive: Option<Derivation>,
}

/// `env.NAME`; the only delivery target in schema version 1.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(try_from = "String", into = "String")]
pub struct EnvTarget(pub String);

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Engine {
    Helm,
    Compose,
    Iac,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Deploy {
    pub engine: Engine,
    /// Pin of an approved `saas_plan_versions` entry (artifact digest included).
    pub plan: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub runner: String,
    pub vm_profile: String,
    pub address_domain: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Tool {
    pub id: String,
    #[serde(default)]
    pub theme: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Branding {
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub logo_url: Option<String>,
    #[serde(default)]
    pub accent_color: Option<String>,
}

/// A template placeholder: `{host}`, `{slug}` or `{field:<id>}`.
#[derive(Debug, PartialEq, Eq)]
pub enum Placeholder<'a> {
    Host,
    Slug,
    Field(&'a str),
}

/// Bound into every instance secret ciphertext; recomputed on each open.
pub fn secret_aad(instance: i64, field: &str, revision: i64) -> String {
    format!("instance:{instance}|field:{field}|rev:{revision}")
}

/// Instance slug: the address label. Mirrors the `instances.slug` CHECK and
/// keeps `i<digits>`, the SaaS onboarding fallback, out of reach; the reserved
/// list lives in PostgreSQL (`instance_slug_allowed`).
pub fn instance_slug(value: &str) -> bool {
    let bytes = value.as_bytes();
    let saas_fallback = bytes.first() == Some(&b'i') && bytes[1..].iter().all(u8::is_ascii_digit);
    !saas_fallback
        && (3..=40).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes[bytes.len() - 1] != b'-'
        && bytes.get(2..4) != Some(b"--")
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Upper bound of one stored value as JSON text (`instance_values` CHECK).
const MAX_ENCODED_VALUE: usize = 8192;

/// Longest password bcrypt hashes without truncation: 72 bytes including the
/// terminating NUL (`bcrypt::non_truncating_hash` refuses 72 and more).
const BCRYPT_MAX_BYTES: u8 = 71;

pub fn identifier(value: &str) -> bool {
    (1..=63).contains(&value.len())
        && value.as_bytes()[0].is_ascii_lowercase()
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

fn reference(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn hostname(value: &str) -> bool {
    (1..=200).contains(&value.len())
        && value.contains('.')
        && value.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

fn short_text(value: &str, max: usize) -> bool {
    (1..=max).contains(&value.chars().count()) && !value.chars().any(char::is_control)
}

impl TryFrom<String> for EnvTarget {
    type Error = String;
    fn try_from(value: String) -> Result<Self, String> {
        let name = value
            .strip_prefix("env.")
            .filter(|name| {
                (1..=128).contains(&name.len())
                    && !name.as_bytes()[0].is_ascii_digit()
                    && name
                        .bytes()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
            })
            .ok_or("target must be env.NAME with an upper-case name")?;
        Ok(Self(name.to_owned()))
    }
}

impl From<EnvTarget> for String {
    fn from(value: EnvTarget) -> Self {
        format!("env.{}", value.0)
    }
}

fn call<'a>(value: &'a str, name: &str) -> Option<&'a str> {
    value
        .strip_prefix(name)?
        .strip_prefix('(')?
        .strip_suffix(')')
}

impl TryFrom<String> for GeneratedKind {
    type Error = String;
    fn try_from(value: String) -> Result<Self, String> {
        call(&value, "password")
            .and_then(|n| n.parse::<u8>().ok())
            .filter(|n| (12..=128).contains(n))
            .map(Self::Password)
            .ok_or_else(|| "generated kind must be password(12..128)".into())
    }
}

impl From<GeneratedKind> for String {
    fn from(value: GeneratedKind) -> Self {
        match value {
            GeneratedKind::Password(n) => format!("password({n})"),
        }
    }
}

impl TryFrom<String> for Derivation {
    type Error = String;
    fn try_from(value: String) -> Result<Self, String> {
        if value == "sha256" {
            return Ok(Self::Sha256);
        }
        call(&value, "bcrypt")
            .and_then(|cost| cost.parse::<u32>().ok())
            .filter(|cost| (10..=14).contains(cost))
            .map(Self::Bcrypt)
            .ok_or_else(|| "derivation must be sha256 or bcrypt(10..14)".into())
    }
}

impl From<Derivation> for String {
    fn from(value: Derivation) -> Self {
        match value {
            Derivation::Bcrypt(cost) => format!("bcrypt({cost})"),
            Derivation::Sha256 => "sha256".into(),
        }
    }
}

impl TryFrom<String> for Delivery {
    type Error = String;
    fn try_from(value: String) -> Result<Self, String> {
        let (derive, target) = value
            .split_once(" -> ")
            .ok_or("delivery must be `<plain|sha256|bcrypt(n)> -> env.NAME`")?;
        Ok(Self {
            derive: (derive != "plain")
                .then(|| Derivation::try_from(derive.to_owned()))
                .transpose()?,
            target: EnvTarget::try_from(target.to_owned())?,
        })
    }
}

impl From<Delivery> for String {
    fn from(value: Delivery) -> Self {
        let derive = value.derive.map_or_else(|| "plain".into(), String::from);
        format!("{derive} -> {}", String::from(value.target))
    }
}

/// Parse a template of literal text and placeholders; braces are reserved.
pub fn placeholders(template: &str) -> Option<Vec<Placeholder<'_>>> {
    let mut found = Vec::new();
    let mut rest = template;
    while let Some(start) = rest.find(['{', '}']) {
        let tail = rest[start..].strip_prefix('{')?;
        let end = tail.find('}')?;
        let name = &tail[..end];
        found.push(match name {
            "host" => Placeholder::Host,
            "slug" => Placeholder::Slug,
            _ => Placeholder::Field(name.strip_prefix("field:").filter(|id| identifier(id))?),
        });
        rest = &tail[end + 1..];
    }
    Some(found)
}

/// Replace placeholders; `None` when the template is invalid or a value is missing.
pub fn render(
    template: &str,
    host: &str,
    slug: &str,
    value: impl Fn(&str) -> Option<String>,
) -> Option<String> {
    placeholders(template)?;
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        let end = rest[start..].find('}')? + start;
        match &rest[start + 1..end] {
            "host" => out.push_str(host),
            "slug" => out.push_str(slug),
            name => out.push_str(&value(&name[6..])?),
        }
        rest = &rest[end + 1..];
    }
    out.push_str(rest);
    Some(out)
}

impl Field {
    /// Type check for a submitted value. Secret fields accept strings only.
    /// Strings never contain control characters (no multi-line type exists)
    /// and every value fits the stored size as JSON.
    pub fn accepts(&self, value: &Value) -> bool {
        if let Value::String(s) = value
            && s.chars().any(char::is_control)
        {
            return false;
        }
        if serde_json::to_string(value).map_or(true, |encoded| encoded.len() > MAX_ENCODED_VALUE) {
            return false;
        }
        match (self.kind, value) {
            (FieldType::Bool, Value::Bool(_)) => !self.secret,
            (FieldType::Int, Value::Number(n)) => !self.secret && n.is_i64(),
            (FieldType::Uuid, Value::String(s)) => {
                s.len() == 36
                    && s.bytes().enumerate().all(|(i, b)| match i {
                        8 | 13 | 18 | 23 => b == b'-',
                        _ => b.is_ascii_hexdigit(),
                    })
            }
            (FieldType::Text, Value::String(s)) => (1..=4096).contains(&s.len()),
            (FieldType::Url, Value::String(s)) => {
                s.len() <= 2048
                    && url::Url::parse(s).is_ok_and(|url| {
                        matches!(url.scheme(), "https" | "http") && url.host().is_some()
                    })
            }
            (FieldType::Email, Value::String(s)) => s.split_once('@').is_some_and(|(l, d)| {
                (1..=64).contains(&l.len())
                    && s.len() <= 254
                    && hostname(&d.to_ascii_lowercase())
                    && !l
                        .bytes()
                        .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
            }),
            _ => false,
        }
    }
}

impl OfferingSpec {
    /// Parse and validate a submitted specification; errors are operator-facing.
    pub fn parse(value: Value) -> Result<Self, String> {
        if value.get("lifecycle").is_some_and(|v| !v.is_object()) {
            return Err("lifecycle must be an object".into());
        }
        let spec: Self = serde_json::from_value(value).map_err(|error| error.to_string())?;
        spec.validate()?;
        Ok(spec)
    }

    pub fn field(&self, id: &str) -> Option<&Field> {
        self.fields.iter().find(|field| field.id == id)
    }

    pub fn generated(&self, id: &str) -> Option<&Generated> {
        self.generated.iter().find(|value| value.id == id)
    }

    /// Owner policy (ADR 0010): the database viewer is for operators and for
    /// customers' own databases, never for SaaS customers' databases.
    pub fn check_mode(&self, saas_mode: bool) -> Result<(), String> {
        if saas_mode && self.tools.iter().any(|tool| tool.id == DATABASE_VIEWER) {
            return Err("SaaS-mode offerings cannot include the database-viewer tool".into());
        }
        Ok(())
    }

    pub fn validate(&self) -> Result<(), String> {
        let fail = |message: &str| Err(message.to_owned());
        if self.schema != SCHEMA_VERSION {
            return fail("unsupported schema version");
        }
        if let Some(policy) = &self.lifecycle
            && !(0..=MAX_DELETE_GRACE_SECONDS).contains(&policy.delete_grace)
        {
            return fail("lifecycle.delete_grace must be 0–2592000 seconds");
        }
        if self.fields.len() + self.generated.len() > 64 || self.derived.len() > 64 {
            return fail("too many fields");
        }
        let mut labels = self
            .fields
            .iter()
            .filter_map(|field| field.label.as_deref())
            .chain(
                self.generated
                    .iter()
                    .filter_map(|item| item.label.as_deref()),
            );
        if labels.any(|label| label.trim().is_empty() || !short_text(label, 100)) {
            return fail("field labels must contain 1–100 characters without control characters");
        }
        let mut ids = BTreeSet::new();
        let mut targets = BTreeSet::new();
        for field in &self.fields {
            if !identifier(&field.id) || !ids.insert(field.id.as_str()) {
                return fail("field IDs must be unique lower-case identifiers");
            }
            if !targets.insert(&field.target) {
                return fail("delivery targets must be unique");
            }
            let roles: BTreeSet<_> = field.edit.iter().collect();
            if roles.is_empty() || roles.len() != field.edit.len() {
                return fail("fields need distinct edit roles");
            }
            if !field.secret
                && (field.reveal != Reveal::None || field.operator != OperatorAccess::None)
            {
                return fail("only secret fields have reveal policies");
            }
            if field.secret && matches!(field.kind, FieldType::Bool | FieldType::Int) {
                return fail("secret fields must be string-typed");
            }
        }
        for value in &self.generated {
            if !identifier(&value.id) || !ids.insert(value.id.as_str()) {
                return fail("generated IDs must be unique lower-case identifiers");
            }
            if !targets.insert(&value.deliver.target) {
                return fail("delivery targets must be unique");
            }
            let GeneratedKind::Password(length) = value.kind;
            if matches!(value.deliver.derive, Some(Derivation::Bcrypt(_)))
                && length > BCRYPT_MAX_BYTES
            {
                return fail("bcrypt uses at most 71 bytes; use password(12..71)");
            }
        }
        for derived in &self.derived {
            if !targets.insert(&derived.target) || derived.value.len() > 1024 {
                return fail("derived targets must be unique and templates short");
            }
            // A rendered template has no length bound below bcrypt's 72 bytes.
            if matches!(derived.derive, Some(Derivation::Bcrypt(_))) {
                return fail("bcrypt derives only generated passwords; use sha256 for templates");
            }
            let Some(parts) = placeholders(&derived.value) else {
                return fail("templates allow only {host}, {slug} and {field:<id>}");
            };
            for part in parts {
                if let Placeholder::Field(id) = part {
                    let secret = match (self.field(id), self.generated(id)) {
                        (Some(field), _) => field.secret,
                        (None, Some(_)) => true,
                        (None, None) => return fail("template references an unknown field"),
                    };
                    if secret && derived.derive.is_none() {
                        return fail("secret values reach templates only through a derivation");
                    }
                }
            }
        }
        if self.deploy.plan.len() != 64
            || !self
                .deploy
                .plan
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return fail("deploy.plan must be a SaaS plan pin");
        }
        if !reference(&self.target.runner)
            || !reference(&self.target.vm_profile)
            || !hostname(&self.target.address_domain)
        {
            return fail("invalid target");
        }
        let mut tools = BTreeSet::new();
        for tool in &self.tools {
            if !reference(&tool.id)
                || !tools.insert(tool.id.as_str())
                || tool.theme.as_deref().is_some_and(|theme| !reference(theme))
            {
                return fail("invalid tool");
            }
        }
        let branding = &self.branding;
        if branding
            .display_name
            .as_deref()
            .is_some_and(|v| !short_text(v, 100))
            || branding.logo_url.as_deref().is_some_and(|v| {
                url::Url::parse(v).map_or(true, |url| url.scheme() != "https") || v.len() > 2048
            })
            || branding.accent_color.as_deref().is_some_and(|v| {
                v.len() != 7
                    || !v.starts_with('#')
                    || !v[1..].bytes().all(|b| b.is_ascii_hexdigit())
            })
        {
            return fail("invalid branding");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn deletion_grace_is_optional_and_bounded() {
        let mut spec = sample();
        let legacy = OfferingSpec::parse(spec.clone()).unwrap();
        assert!(legacy.lifecycle.is_none());
        for invalid in [json!(null), json!([]), json!({}), json!({"unknown":1})] {
            spec["lifecycle"] = invalid;
            assert!(OfferingSpec::parse(spec.clone()).is_err());
        }
        for value in json!([-1, 2592001, "24h", 1.5, null]).as_array().unwrap() {
            spec["lifecycle"] = json!({"delete_grace":value});
            assert!(OfferingSpec::parse(spec.clone()).is_err());
        }
        for seconds in [0, MAX_DELETE_GRACE_SECONDS] {
            spec["lifecycle"] = json!({"delete_grace":seconds});
            let parsed = OfferingSpec::parse(spec.clone()).unwrap();
            assert_eq!(parsed.lifecycle.unwrap().delete_grace, seconds);
        }
    }

    fn sample() -> Value {
        json!({
            "schema": 1,
            "fields": [
                {"id": "entra_tenant_id", "type": "uuid", "edit": ["org_admin", "operator"],
                 "target": "env.ENTRA_TENANT_ID"},
                {"id": "entra_client_secret", "type": "text", "secret": true,
                 "edit": ["org_admin", "operator_with_reason"], "reveal": "none",
                 "target": "env.ENTRA_CLIENT_SECRET"}
            ],
            "generated": [
                {"id": "breakglass", "kind": "password(18)", "reveal": "org_admin_once",
                 "operator": "reveal_with_reason", "deliver": "bcrypt(12) -> env.BREAKGLASS_PASSWORD_HASH"}
            ],
            "derived": [
                {"target": "env.ENTRA_REDIRECT_URI", "value": "https://{host}/api/auth/callback"},
                {"target": "env.TENANT_KEY", "value": "{slug}:{field:entra_tenant_id}"},
                {"target": "env.BREAKGLASS_DIGEST", "value": "{field:breakglass}", "derive": "sha256"}
            ],
            "deploy": {"engine": "helm", "plan": "a".repeat(64)},
            "target": {"runner": "eu", "vm_profile": "cx22", "address_domain": "apps.example.eu"},
            "tools": [{"id": "database-viewer", "theme": "pachtify"}],
            "branding": {"display_name": "Pachtify360", "accent_color": "#0a7f5c"}
        })
    }

    fn with(path: &str, value: Value) -> Result<OfferingSpec, String> {
        let mut spec = sample();
        let (parent, key) = path.rsplit_once('/').unwrap();
        match spec.pointer_mut(parent).unwrap() {
            Value::Array(items) => items[key.parse::<usize>().unwrap()] = value,
            object => {
                object[key] = value;
            }
        }
        OfferingSpec::parse(spec)
    }

    #[test]
    fn labels_are_optional_display_metadata() {
        let unlabelled = serde_json::to_value(OfferingSpec::parse(sample()).unwrap()).unwrap();
        for group in ["fields", "generated"] {
            assert!(unlabelled[group][0].get("label").is_none());
            let path = format!("/{group}/0/label");
            let spec = with(&path, json!("Standort & Größe")).unwrap();
            let stored = serde_json::to_value(spec).unwrap();
            assert_eq!(stored[group][0]["label"], "Standort & Größe");
            assert_eq!(stored[group][0]["id"], unlabelled[group][0]["id"]);
            for invalid in [json!(" "), json!("a\nb"), json!("a".repeat(101)), json!(17)] {
                assert!(with(&path, invalid).is_err());
            }
        }
    }

    #[test]
    fn valid_spec_round_trips_canonically() {
        let spec = OfferingSpec::parse(sample()).unwrap();
        let stored = serde_json::to_value(&spec).unwrap();
        assert_eq!(
            stored["generated"][0]["deliver"],
            "bcrypt(12) -> env.BREAKGLASS_PASSWORD_HASH"
        );
        assert_eq!(stored["fields"][0]["secret"], false);
        assert_eq!(stored["fields"][0]["reveal"], "none");
        assert_eq!(spec.generated[0].kind, GeneratedKind::Password(18));
        let again = OfferingSpec::parse(stored.clone()).unwrap();
        assert_eq!(serde_json::to_value(again).unwrap(), stored);
    }

    #[test]
    fn rejects_unknown_keys_versions_and_bad_language() {
        let mut extra = sample();
        extra["script"] = json!("rm -rf /");
        assert!(OfferingSpec::parse(extra).is_err());
        assert!(with("/schema", json!(2)).is_err());
        assert!(with("/fields/0/target", json!("file./etc/passwd")).is_err());
        assert!(with("/fields/0/target", json!("env.lower")).is_err());
        assert!(with("/fields/1/target", json!("env.ENTRA_TENANT_ID")).is_err());
        assert!(with("/fields/0/edit", json!([])).is_err());
        assert!(with("/fields/0/edit", json!(["root"])).is_err());
        assert!(with("/fields/0/reveal", json!("org_admin")).is_err());
        assert!(with("/fields/1/type", json!("bool")).is_err());
        assert!(with("/generated/0/kind", json!("password(4)")).is_err());
        assert!(with("/generated/0/kind", json!("script(1)")).is_err());
        assert!(with("/generated/0/deliver", json!("bcrypt(31) -> env.X")).is_err());
        assert!(with("/generated/0/deliver", json!("eval -> env.X")).is_err());
        assert!(with("/generated/0/kind", json!("password(72)")).is_err());
        assert!(with("/generated/0/kind", json!("password(71)")).is_ok());
        assert!(with("/derived/2/derive", json!("bcrypt(10)")).is_err());
        assert!(with("/generated/0/id", json!("entra_tenant_id")).is_err());
        assert!(with("/derived/0/value", json!("{env.HOME}")).is_err());
        assert!(with("/derived/0/value", json!("{field:missing}")).is_err());
        assert!(with("/derived/0/value", json!("x}")).is_err());
        assert!(with("/derived/0/value", json!("{host")).is_err());
        assert!(with("/derived/0/value", json!("{field:entra_client_secret}")).is_err());
        assert!(with("/derived/2/derive", json!("md5")).is_err());
        assert!(with("/derived/2/derive", json!(null)).is_err());
        assert!(with("/deploy/plan", json!("latest")).is_err());
        assert!(with("/deploy/engine", json!("shell")).is_err());
        assert!(with("/target/address_domain", json!("localhost")).is_err());
        assert!(with("/tools/0/theme", json!("../x")).is_err());
        assert!(with("/branding/logo_url", json!("http://x.example/logo.png")).is_err());
        assert!(with("/branding/accent_color", json!("red")).is_err());
    }

    #[test]
    fn templates_render_only_known_placeholders() {
        let value = |id: &str| (id == "tenant").then(|| "42".to_owned());
        assert_eq!(
            render(
                "https://{host}/{slug}/{field:tenant}",
                "a.example.eu",
                "a",
                value
            )
            .as_deref(),
            Some("https://a.example.eu/a/42")
        );
        assert_eq!(render("{field:other}", "h", "s", value), None);
        assert_eq!(render("{user}", "h", "s", value), None);
        assert_eq!(render("plain", "h", "s", value).as_deref(), Some("plain"));
    }

    #[test]
    fn field_types_are_checked() {
        let spec = OfferingSpec::parse(sample()).unwrap();
        let tenant = spec.field("entra_tenant_id").unwrap();
        assert!(tenant.accepts(&json!("3f2504e0-4f89-11d3-9a0c-0305e82c3301")));
        assert!(!tenant.accepts(&json!("3f2504e0")));
        assert!(!tenant.accepts(&json!(true)));
        let secret = spec.field("entra_client_secret").unwrap();
        assert!(secret.accepts(&json!("s3cret")));
        assert!(!secret.accepts(&json!("")));
        let mut url = tenant.clone();
        url.kind = FieldType::Url;
        assert!(url.accepts(&json!("https://login.example.eu/x")));
        assert!(!url.accepts(&json!("javascript:alert(1)")));
        url.kind = FieldType::Email;
        assert!(url.accepts(&json!("admin@example.eu")));
        assert!(!url.accepts(&json!("admin@localhost")));
        url.kind = FieldType::Int;
        assert!(url.accepts(&json!(5)) && !url.accepts(&json!(1.5)));
    }

    #[test]
    fn strings_refuse_control_characters_and_oversized_encodings() {
        let spec = OfferingSpec::parse(sample()).unwrap();
        let secret = spec.field("entra_client_secret").unwrap();
        for bad in ["a\nb", "a\rb", "a\u{0}b", "tab\there", "\u{1b}[31m"] {
            assert!(!secret.accepts(&json!(bad)), "{bad:?}");
        }
        let mut url = secret.clone();
        url.secret = false;
        url.kind = FieldType::Url;
        assert!(!url.accepts(&json!("https://login.example.eu/\nx")));
        // 4096 quotes stay within the byte limit but not the encoded one.
        assert!(!secret.accepts(&json!("\"".repeat(4096))));
        assert!(secret.accepts(&json!("x".repeat(4096))));
        assert!(!secret.accepts(&json!("x".repeat(4097))));
    }

    #[test]
    fn instance_slugs_match_the_database_check() {
        for good in [
            "abc",
            "acme-prod",
            "a1-2",
            "i12a",
            "ibm",
            &format!("a{}", "b".repeat(39)),
        ] {
            assert!(instance_slug(good), "{good}");
        }
        for bad in [
            "ab",
            "1abc",
            "-abc",
            "abc-",
            "Acme",
            "xn--abc",
            "ab--c",
            "a_b",
            "i123",
            "i1234567890123456789",
            "",
            &format!("a{}", "b".repeat(40)),
        ] {
            assert!(!instance_slug(bad), "{bad}");
        }
    }

    #[test]
    fn saas_mode_refuses_the_database_viewer() {
        let spec = OfferingSpec::parse(sample()).unwrap();
        assert!(spec.check_mode(false).is_ok());
        assert!(spec.check_mode(true).is_err());
        let without = with("/tools", json!([{"id": "other-tool"}])).unwrap();
        assert!(without.check_mode(true).is_ok());
    }

    #[test]
    fn aad_binds_instance_field_and_revision() {
        assert_eq!(
            secret_aad(7, "breakglass", 3),
            "instance:7|field:breakglass|rev:3"
        );
    }
}
