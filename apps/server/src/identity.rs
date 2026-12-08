use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::http::{HeaderMap, header::AUTHORIZATION};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, jwk::JwkSet};
use reqwest::Url;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;
use wire::cloud::FailureCode;

use crate::{
    cache::{JWKS_TTL, JwksCache},
    domain::{Error, Result},
};

#[derive(Clone)]
pub struct Actor {
    pub issuer: String,
    pub subject: String,
    pub expiry: u64,
    pub scopes: Option<Vec<String>>,
    pub(crate) mcp_token_hash: Option<[u8; 32]>,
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
    pub(crate) issuer: &'a str,
    pub(crate) subject: &'a str,
}

impl<'a> IdentityBinding<'a> {
    pub fn new(issuer: &'a str, subject: &'a str) -> anyhow::Result<Self> {
        validate_issuer(issuer)?;
        anyhow::ensure!(
            (1..=256).contains(&subject.len()),
            "invalid identity subject"
        );
        Ok(Self { issuer, subject })
    }
}

#[derive(Clone)]
pub struct Identity(Arc<ProductIdentity>);

#[derive(Clone)]
pub struct OperatorIdentity(Arc<StaffIdentity>);

struct StaffIdentity {
    verifier: Verifier,
    profile: AccountIdentityConfig,
    subjects: BTreeSet<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OperatorIdentityConfig {
    issuer: String,
    audience: String,
    client_id: String,
    userinfo_url: String,
    subjects: Vec<String>,
    required_userinfo_claim: Option<UserInfoClaim>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct UserInfoClaim {
    name: String,
    value: String,
}

impl UserInfoClaim {
    fn matches(&self, info: &UserInfo) -> bool {
        info.additional
            .get(&self.name)
            .and_then(serde_json::Value::as_str)
            == Some(self.value.as_str())
    }

    fn is_valid(&self) -> bool {
        valid_profile_value(&self.name)
            && valid_profile_value(&self.value)
            && !["sub", "email", "email_verified"].contains(&self.name.as_str())
    }
}

struct StaffAccountAdmission {
    home: UserInfoClaim,
    subjects: BTreeSet<String>,
}

impl OperatorIdentityConfig {
    fn account_admission(
        &self,
        issuer: &str,
        accounts: &AccountIdentityConfig,
    ) -> anyhow::Result<Option<StaffAccountAdmission>> {
        let Some((admin, cloud)) = self
            .required_userinfo_claim
            .as_ref()
            .zip(accounts.required_userinfo_claim.as_ref())
        else {
            return Ok(None);
        };
        if self.issuer != issuer || admin.name != cloud.name || admin.value == cloud.value {
            return Ok(None);
        }
        anyhow::ensure!(
            admin.is_valid() && self.client_id != accounts.client_id,
            "staff customer access requires a valid home claim and separate clients"
        );
        Ok(Some(StaffAccountAdmission {
            home: admin.clone(),
            subjects: staff_subjects(&self.subjects)?,
        }))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AccountIdentityConfig {
    audience: String,
    client_id: String,
    userinfo_url: String,
    required_userinfo_claim: Option<UserInfoClaim>,
    #[serde(default)]
    self_service_registration: bool,
}

pub(crate) struct AccountActor {
    actor: Actor,
    email: Option<String>,
}

impl AccountActor {
    pub(crate) fn actor(&self) -> &Actor {
        &self.actor
    }

    pub(crate) fn email(&self) -> Option<&str> {
        self.email.as_deref()
    }
}

struct ProductIdentity {
    verifier: Verifier,
    api: String,
    mcp: String,
    accounts: Option<AccountIdentityConfig>,
    delegated_mcp_client: Option<String>,
    operator_audience: Option<String>,
    staff_accounts: Option<StaffAccountAdmission>,
}

struct Verifier {
    issuer: String,
    discovery: Url,
    http: reqwest::Client,
    keys: Arc<dyn JwksCache>,
    refresh: Mutex<()>,
}

#[derive(Deserialize)]
struct Discovery {
    issuer: String,
    jwks_uri: String,
}

#[derive(Deserialize)]
struct Claims {
    sub: String,
    exp: u64,
    aud: Audience,
    #[serde(default)]
    scope: Option<String>,
    azp: Option<String>,
    client_id: Option<String>,
    act: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct UserInfo {
    sub: String,
    email: Option<String>,
    #[serde(default)]
    email_verified: bool,
    #[serde(flatten)]
    additional: BTreeMap<String, serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Audience {
    Single(String),
    Multiple(Vec<String>),
}

impl Audience {
    fn contains(&self, audience: &str) -> bool {
        match self {
            Self::Single(value) => value == audience,
            Self::Multiple(values) => values.iter().any(|value| value == audience),
        }
    }

    fn staff_only(&self, audience: &str, client: &str) -> bool {
        self.contains(audience)
            && match self {
                Self::Single(_) => true,
                Self::Multiple(values) => values
                    .iter()
                    .all(|value| value == audience || value == client),
            }
    }
}

impl Identity {
    pub fn new(
        issuer: String,
        api: String,
        mcp: String,
        keys: Arc<dyn JwksCache>,
    ) -> anyhow::Result<Self> {
        Self::new_with_accounts(issuer, api, mcp, keys, None, None, None)
    }

    pub fn new_with_accounts(
        issuer: String,
        api: String,
        mcp: String,
        keys: Arc<dyn JwksCache>,
        accounts: Option<AccountIdentityConfig>,
        delegated_mcp_client: Option<String>,
        operator: Option<&OperatorIdentityConfig>,
    ) -> anyhow::Result<Self> {
        anyhow::ensure!(
            !api.is_empty() && !mcp.is_empty() && api != mcp,
            "configure distinct API and MCP audiences"
        );
        let verifier = Verifier::new(issuer, keys)?;
        if let Some(profile) = &accounts {
            anyhow::ensure!(
                ![&api, &mcp].contains(&&profile.audience),
                "account identity requires a distinct audience"
            );
            verifier.validate_profile(profile)?;
        }
        let operator_audience = operator.map(|profile| profile.audience.clone());
        anyhow::ensure!(
            operator_audience
                .as_ref()
                .is_none_or(|audience| audience != &api
                    && audience != &mcp
                    && accounts
                        .as_ref()
                        .is_none_or(|profile| &profile.audience != audience)),
            "operator identity requires a distinct audience"
        );
        let staff_accounts = match (operator, &accounts) {
            (Some(operator), Some(accounts)) => {
                operator.account_admission(&verifier.issuer, accounts)?
            }
            _ => None,
        };
        Ok(Self(Arc::new(ProductIdentity {
            verifier,
            api,
            mcp,
            accounts,
            delegated_mcp_client,
            operator_audience,
            staff_accounts,
        })))
    }

    pub fn issuer(&self) -> &str {
        &self.0.verifier.issuer
    }

    pub fn accounts_enabled(&self) -> bool {
        self.0.accounts.is_some()
    }

    pub fn mcp_delegated(&self) -> bool {
        self.0.delegated_mcp_client.is_some()
    }

    pub async fn header(&self, headers: &HeaderMap, mcp: bool) -> Result<Actor> {
        let auth = headers
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok());
        self.bearer(auth, mcp).await
    }

    pub async fn bearer(&self, auth: Option<&str>, mcp: bool) -> Result<Actor> {
        let verifier = &self.0;
        let audience = if mcp { &verifier.mcp } else { &verifier.api };
        let token = bearer_token(auth)?;
        let claims = self.verify_token(token, audience).await?;
        let mcp_token_hash =
            if let Some(client) = verifier.delegated_mcp_client.as_deref().filter(|_| mcp) {
                let authorized_party = claims.client_id.as_deref().or(claims.azp.as_deref());
                if authorized_party != Some(client)
                    || claims.azp.as_deref().is_some_and(|azp| azp != client)
                    || claims.act.is_some()
                {
                    return Err(FailureCode::Unauthenticated.into());
                }
                Some(Sha256::digest(token).into())
            } else {
                None
            };
        let scopes = mcp.then(|| {
            claims
                .scope
                .unwrap_or_default()
                .split_ascii_whitespace()
                .map(str::to_owned)
                .collect()
        });
        Ok(Actor {
            issuer: verifier.verifier.issuer.clone(),
            subject: claims.sub,
            expiry: claims.exp,
            scopes,
            mcp_token_hash,
        })
    }

    pub(crate) async fn account(&self, headers: &HeaderMap) -> Result<AccountActor> {
        self.verified_account(headers, false).await
    }

    pub(crate) async fn registration_account(&self, headers: &HeaderMap) -> Result<AccountActor> {
        if !self
            .0
            .accounts
            .as_ref()
            .is_some_and(|profile| profile.self_service_registration)
        {
            return Err(FailureCode::OfferingUnavailable.into());
        }
        self.verified_account(headers, true).await
    }

    async fn verified_account(
        &self,
        headers: &HeaderMap,
        registering: bool,
    ) -> Result<AccountActor> {
        let verifier = &self.0;
        let profile = verifier.accounts.as_ref().ok_or(FailureCode::Forbidden)?;
        let auth = headers
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok());
        let token = bearer_token(auth)?;
        let claims = self.verify_token(token, &profile.audience).await?;
        let info = verifier
            .verifier
            .verify_userinfo(profile, token, &claims)
            .await?;
        if profile
            .required_userinfo_claim
            .as_ref()
            .is_some_and(|home| !home.matches(&info))
        {
            let admitted_staff = !registering
                && verifier.staff_accounts.as_ref().is_some_and(|staff| {
                    staff.subjects.contains(&claims.sub) && staff.home.matches(&info)
                });
            if !admitted_staff {
                return Err(FailureCode::Forbidden.into());
            }
        }
        let actor = Actor {
            issuer: verifier.verifier.issuer.clone(),
            subject: claims.sub,
            expiry: claims.exp,
            scopes: Some(vec!["account.workspaces".into()]),
            mcp_token_hash: None,
        };
        actor.require_active()?;
        Ok(AccountActor {
            actor,
            email: info.email,
        })
    }

    async fn verify_token(&self, token: &str, audience: &str) -> Result<Claims> {
        let claims = self.0.verifier.verify_token(token, audience).await?;
        let other_resource = [&self.0.api, &self.0.mcp]
            .into_iter()
            .chain(self.0.accounts.iter().map(|profile| &profile.audience))
            .any(|candidate| candidate != audience && claims.aud.contains(candidate));
        if other_resource
            || self
                .0
                .operator_audience
                .as_ref()
                .is_some_and(|staff| claims.aud.contains(staff))
        {
            return Err(FailureCode::Unauthenticated.into());
        }
        Ok(claims)
    }
}

impl OperatorIdentity {
    pub fn new(config: OperatorIdentityConfig, keys: Arc<dyn JwksCache>) -> anyhow::Result<Self> {
        let verifier = Verifier::new(config.issuer, keys)?;
        let profile = AccountIdentityConfig {
            audience: config.audience,
            client_id: config.client_id,
            userinfo_url: config.userinfo_url,
            required_userinfo_claim: config.required_userinfo_claim,
            self_service_registration: false,
        };
        verifier.validate_profile(&profile)?;
        Ok(Self(Arc::new(StaffIdentity {
            verifier,
            profile,
            subjects: staff_subjects(&config.subjects)?,
        })))
    }

    pub(crate) async fn authorize(&self, headers: &HeaderMap) -> Result<IdentityBinding<'_>> {
        let staff = &self.0;
        let token = bearer_token(
            headers
                .get(AUTHORIZATION)
                .and_then(|value| value.to_str().ok()),
        )?;
        let claims = staff
            .verifier
            .verify_token(token, &staff.profile.audience)
            .await?;
        if !claims
            .aud
            .staff_only(&staff.profile.audience, &staff.profile.client_id)
        {
            return Err(FailureCode::Unauthenticated.into());
        }
        let subject = staff
            .subjects
            .get(&claims.sub)
            .ok_or(FailureCode::Forbidden)?;
        let info = staff
            .verifier
            .verify_userinfo(&staff.profile, token, &claims)
            .await?;
        if staff
            .profile
            .required_userinfo_claim
            .as_ref()
            .is_some_and(|home| !home.matches(&info))
        {
            return Err(FailureCode::Forbidden.into());
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| FailureCode::Unavailable)?;
        if now.as_secs() >= claims.exp {
            return Err(FailureCode::Unauthenticated.into());
        }
        Ok(IdentityBinding {
            issuer: &staff.verifier.issuer,
            subject,
        })
    }
}

fn staff_subjects(subjects: &[String]) -> anyhow::Result<BTreeSet<String>> {
    anyhow::ensure!(
        (1..=128).contains(&subjects.len()) && subjects.iter().all(|id| valid_profile_value(id)),
        "operator identity needs an explicit staff subject allowlist"
    );
    let distinct: BTreeSet<_> = subjects.iter().cloned().collect();
    anyhow::ensure!(
        distinct.len() == subjects.len(),
        "duplicate operator subject"
    );
    Ok(distinct)
}

fn valid_profile_value(value: &str) -> bool {
    (1..=256).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_graphic())
}

impl Verifier {
    fn new(issuer: String, keys: Arc<dyn JwksCache>) -> anyhow::Result<Self> {
        validate_issuer(&issuer)?;
        let discovery = Url::parse(&format!(
            "{}/.well-known/openid-configuration",
            issuer.trim_end_matches('/')
        ))?;
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            issuer,
            discovery,
            http,
            keys,
            refresh: Mutex::new(()),
        })
    }

    fn validate_profile(&self, profile: &AccountIdentityConfig) -> anyhow::Result<()> {
        let userinfo = Url::parse(&profile.userinfo_url)?;
        anyhow::ensure!(
            valid_profile_value(&profile.audience)
                && valid_profile_value(&profile.client_id)
                && profile.audience != profile.client_id
                && (!profile.self_service_registration
                    || profile.required_userinfo_claim.is_some())
                && allowed_url(&userinfo)
                && userinfo.query().is_none()
                && userinfo.origin() == self.discovery.origin()
                && profile
                    .required_userinfo_claim
                    .as_ref()
                    .is_none_or(UserInfoClaim::is_valid),
            "identity requires a distinct audience, registered client and issuer-local UserInfo URL"
        );
        Ok(())
    }

    async fn verify_userinfo(
        &self,
        profile: &AccountIdentityConfig,
        token: &str,
        claims: &Claims,
    ) -> Result<UserInfo> {
        let client = claims.client_id.as_deref().or(claims.azp.as_deref());
        if client != Some(profile.client_id.as_str())
            || claims
                .azp
                .as_ref()
                .is_some_and(|azp| azp != &profile.client_id)
            || claims.act.is_some()
        {
            return Err(FailureCode::Unauthenticated.into());
        }
        let request = self
            .http
            .get(profile.userinfo_url.clone())
            .bearer_auth(token);
        let response = request.send().await.map_err(|_| FailureCode::Unavailable)?;
        match response.status().as_u16() {
            401 | 403 => return Err(FailureCode::Unauthenticated.into()),
            200 => {}
            _ => return Err(FailureCode::Unavailable.into()),
        }
        let info: UserInfo = read_json(response).await?;
        if info.sub != claims.sub || !info.email_verified {
            return Err(FailureCode::Forbidden.into());
        }
        Ok(info)
    }

    async fn verify_token(&self, token: &str, audience: &str) -> Result<Claims> {
        let header =
            jsonwebtoken::decode_header(token).map_err(|_| FailureCode::Unauthenticated)?;
        if header.alg != Algorithm::RS256 || header.kid.as_ref().is_none_or(|kid| kid.len() > 256) {
            return Err(FailureCode::Unauthenticated.into());
        }
        let kid = header.kid.ok_or(FailureCode::Unauthenticated)?;
        let key = self.key(&kid).await?;
        let mut rules = Validation::new(Algorithm::RS256);
        rules.leeway = 0;
        rules.validate_nbf = true;
        rules.set_audience(&[audience]);
        rules.set_issuer(&[&self.issuer]);
        rules.set_required_spec_claims(&["sub", "exp", "iss", "aud"]);
        let claims = jsonwebtoken::decode::<Claims>(token, &key, &rules)
            .map_err(|_| FailureCode::Unauthenticated)?
            .claims;
        if claims.sub.is_empty() || claims.sub.len() > 256 {
            return Err(FailureCode::Unauthenticated.into());
        }
        Ok(claims)
    }
}

fn bearer_token(auth: Option<&str>) -> Result<&str> {
    auth.and_then(|value| value.strip_prefix("Bearer "))
        .filter(|value| (1..=12_288).contains(&value.len()))
        .ok_or_else(|| FailureCode::Unauthenticated.into())
}

impl Verifier {
    async fn key(&self, kid: &str) -> Result<DecodingKey> {
        let keys = self.key_set().await?;
        let key = keys.find(kid).ok_or(FailureCode::Unauthenticated)?;
        DecodingKey::from_jwk(key).map_err(|_| Error::from(FailureCode::Unauthenticated))
    }

    async fn key_set(&self) -> Result<Arc<JwkSet>> {
        if let Some(keys) = self.keys.get(&self.issuer).await {
            return Ok(keys);
        }
        let _refresh = self.refresh.lock().await;
        if let Some(keys) = self.keys.get(&self.issuer).await {
            return Ok(keys);
        }

        let discovery: Discovery = self.load(self.discovery.clone()).await?;
        let jwks = Url::parse(&discovery.jwks_uri).map_err(|_| FailureCode::Unavailable)?;
        if discovery.issuer != self.issuer
            || !allowed_url(&jwks)
            || jwks.origin() != self.discovery.origin()
        {
            return Err(FailureCode::Unavailable.into());
        }
        let keys = Arc::new(self.load(jwks).await?);
        self.keys
            .put(&self.issuer, Arc::clone(&keys), JWKS_TTL)
            .await;
        Ok(keys)
    }

    async fn load<T: serde::de::DeserializeOwned>(&self, url: Url) -> Result<T> {
        let response = self
            .http
            .get(url)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|_| FailureCode::Unavailable)?;
        read_json(response).await
    }
}

async fn read_json<T: serde::de::DeserializeOwned>(mut response: reqwest::Response) -> Result<T> {
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| FailureCode::Unavailable)?
    {
        if body.len() + chunk.len() > 64 * 1024 {
            return Err(FailureCode::Unavailable.into());
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| FailureCode::Unavailable.into())
}

fn validate_issuer(issuer: &str) -> anyhow::Result<()> {
    let url = Url::parse(issuer)?;
    anyhow::ensure!(
        allowed_url(&url) && url.query().is_none() && url.host_str().is_some(),
        "issuer requires HTTPS or loopback HTTP"
    );
    Ok(())
}

fn allowed_url(url: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && (url.scheme() == "https"
            || (url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "[::1]"))))
}
