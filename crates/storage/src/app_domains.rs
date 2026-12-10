use crate::domain::App;
use crate::domain::Error;
use crate::domain::Project;
use crate::domain::Result;
use crate::identity::Actor;
use serde::Deserialize;
use serde::Serialize;
use wire::cloud::FailureCode;

pub const VERIFY_PREFIX: &str = "_spitzli-verify.";

pub const RESERVED_MANAGED_SLUGS: &[&str] = &[
    "admin", "api", "auth", "console", "docs", "login", "mail", "mcp", "registry", "status",
    "support", "www",
];

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ManagedZone {
    #[default]
    Space,
    Site,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum DomainClaim {
    Managed {
        slug: Option<String>,
        #[serde(default)]
        zone: ManagedZone,
    },
    Custom {
        hostname: String,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DomainKind {
    Managed,
    Custom,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DomainStatus {
    AwaitingDns,
    ChallengeExpired,
    RoutingPending,
    Active,
    Pausing,
    Paused,
    Removing,
}

#[derive(Debug, Serialize)]
pub struct DomainChallenge {
    pub name: String,
    #[serde(rename = "type")]
    pub record_type: &'static str,
    pub value: String,
}

#[derive(Debug, Serialize)]
pub struct AppDomain {
    pub id: String,
    pub hostname: String,
    pub kind: DomainKind,
    pub status: DomainStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub challenge: Option<DomainChallenge>,
}

pub fn dns_label(label: &str) -> bool {
    (1..=63).contains(&label.len())
        && label
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && label
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric)
        && label
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

pub fn custom_hostname(input: &str) -> Result<String> {
    let hostname = input
        .strip_suffix('.')
        .unwrap_or(input)
        .to_ascii_lowercase();
    let Some((_, top_level)) = hostname.rsplit_once('.') else {
        return Err(Error::invalid("hostname"));
    };
    if hostname.len() + VERIFY_PREFIX.len() > 253
        || !hostname.split('.').all(dns_label)
        || !top_level.bytes().any(|byte| byte.is_ascii_alphabetic())
        || matches!(top_level, "local" | "localhost" | "invalid" | "onion")
        || ["spitzli.space", "spitzli.site", "spitzli.cloud"]
            .iter()
            .any(|zone| {
                hostname == *zone
                    || hostname
                        .strip_suffix(zone)
                        .is_some_and(|s| s.ends_with('.'))
            })
    {
        return Err(Error::invalid("hostname"));
    }
    Ok(hostname)
}

impl DomainClaim {
    pub fn target(&self, app_name: &str, allow_site: bool) -> Result<(String, &'static str)> {
        match self {
            Self::Custom { hostname } => Ok((custom_hostname(hostname)?, "custom")),
            Self::Managed { slug, zone } => {
                let slug = slug.as_deref().unwrap_or(app_name).to_ascii_lowercase();
                if !dns_label(&slug) || RESERVED_MANAGED_SLUGS.contains(&slug.as_str()) {
                    return Err(Error::invalid("slug"));
                }
                let zone = match zone {
                    ManagedZone::Space => "spitzli.space",
                    ManagedZone::Site if allow_site => "spitzli.site",
                    ManagedZone::Site => return Err(FailureCode::OfferingUnavailable.into()),
                };
                Ok((format!("{slug}.{zone}"), "managed"))
            }
        }
    }
}

#[async_trait::async_trait]
pub trait AppDomainStore: Send + Sync {
    async fn list_app_domains(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
    ) -> Result<Vec<AppDomain>>;
    async fn claim_app_domain(
        &self,
        actor: &Actor,
        target: (Project, App),
        claim: DomainClaim,
        allow_site: bool,
        request_id: &str,
    ) -> Result<AppDomain>;
    async fn app_domain_for_verification(
        &self,
        actor: &Actor,
        target: (Project, App),
        id: i64,
    ) -> Result<AppDomain>;
    async fn record_app_domain_verification(
        &self,
        actor: &Actor,
        target: (Project, App),
        id: i64,
        matched: bool,
        request_id: &str,
    ) -> Result<AppDomain>;
    async fn remove_app_domain(
        &self,
        actor: &Actor,
        target: (Project, App),
        id: i64,
        request_id: &str,
    ) -> Result<()>;
}
