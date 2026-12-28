use crate::Result;
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;
use wire::cloud::FailureCode;
#[derive(Clone)]
pub struct Actor {
    pub issuer: String,
    pub subject: String,
    pub expiry: u64,
    pub scopes: Option<Vec<String>>,
    pub mcp_token_hash: Option<[u8; 32]>,
}

impl Actor {
    pub fn require_active(&self) -> Result<()> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| FailureCode::Unavailable)?;
        if now.as_secs() >= self.expiry {
            return Err(FailureCode::Unauthenticated.into());
        }
        Ok(())
    }

    pub fn permits(&self, action: &str) -> bool {
        self.scopes
            .as_ref()
            .is_none_or(|scopes| scopes.iter().any(|scope| scope == action))
    }
}

pub struct IdentityBinding<'a> {
    issuer: &'a str,
    subject: std::borrow::Cow<'a, str>,
}

impl<'a> IdentityBinding<'a> {
    pub fn issuer(&self) -> &'a str {
        self.issuer
    }
    pub fn subject(&self) -> &str {
        &self.subject
    }

    pub fn owned(issuer: &'a str, subject: String) -> anyhow::Result<Self> {
        validate_issuer(issuer)?;
        anyhow::ensure!(
            (1..=256).contains(&subject.len()),
            "invalid identity subject"
        );
        Ok(Self {
            issuer,
            subject: subject.into(),
        })
    }

    pub fn new(issuer: &'a str, subject: &'a str) -> anyhow::Result<Self> {
        validate_issuer(issuer)?;
        anyhow::ensure!(
            (1..=256).contains(&subject.len()),
            "invalid identity subject"
        );
        Ok(Self {
            issuer,
            subject: subject.into(),
        })
    }
}

pub struct AccountActor {
    actor: Actor,
    email: Option<String>,
    organization: Option<String>,
}

impl AccountActor {
    pub fn new(actor: Actor, verified_email: Option<String>) -> Self {
        Self {
            actor,
            email: verified_email,
            organization: None,
        }
    }

    /// The provider organization named by the profile's admission claim.
    pub fn with_organization(mut self, organization: Option<String>) -> Self {
        self.organization = organization;
        self
    }

    pub fn organization(&self) -> Option<&str> {
        self.organization.as_deref()
    }
    pub fn actor(&self) -> &Actor {
        &self.actor
    }

    pub fn email(&self) -> Option<&str> {
        self.email.as_deref()
    }
}

pub fn validate_issuer(issuer: &str) -> anyhow::Result<()> {
    let url = Url::parse(issuer)?;
    anyhow::ensure!(
        allowed_url(&url) && url.query().is_none(),
        "issuer requires HTTPS or loopback HTTP"
    );
    // PostgreSQL renders mapped and compatible IPv4 addresses with dotted octets.
    let canonical_host = match url.host() {
        Some(url::Host::Ipv6(ip)) => !matches!(
            ip.segments(),
            [0, 0, 0, 0, 0, 0xffff, _, _] | [0, 0, 0, 0, 0, 0, 1..=0xffff, _]
        ),
        Some(url::Host::Domain(host)) => host.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        }),
        Some(url::Host::Ipv4(_)) => true,
        None => false,
    };
    // Reject aliases at ingestion. Token verification still compares iss exactly.
    anyhow::ensure!(
        canonical_host && issuer.len() <= 2048 && issuer == url.as_str().trim_end_matches('/'),
        "use the canonical issuer URL without a trailing slash or default port"
    );
    Ok(())
}

#[cfg(test)]
#[test]
fn canonical_issuers() {
    let cases: Vec<(String, bool)> =
        serde_json::from_str(include_str!("../../../tests/customer-issuers.json")).unwrap();
    for (issuer, accepted) in cases {
        assert_eq!(validate_issuer(&issuer).is_ok(), accepted, "{issuer}");
    }
}

pub fn allowed_url(url: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && (url.scheme() == "https"
            || (url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "[::1]"))))
}
