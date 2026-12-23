pub(crate) mod jwks;

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::http::{HeaderMap, header::AUTHORIZATION};
use cache::Cache;
use jsonwebtoken::{Algorithm, DecodingKey, Validation, jwk::JwkSet};
use jwks::JwksCache;
use reqwest::Url;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use wire::cloud::FailureCode;

use crate::{
    domain::{Error, Result},
    storage::organizations::OrganizationStore,
};

pub use spitzli_domain::identity::{AccountActor, Actor, IdentityBinding};
use spitzli_domain::identity::{allowed_url, validate_issuer};

#[derive(Clone)]
pub struct Identity(Arc<ProductIdentity>);

#[derive(Clone)]
pub struct OperatorIdentity(Arc<StaffIdentity>);

struct StaffIdentity {
    iam_installation: Option<String>,
    identity_api_audience: Option<String>,
    verifier: Verifier,
    profile: AccountIdentityConfig,
    subjects: BTreeSet<String>,
    step_up: StepUpConfig,
}

/// Break-glass step-up: the operator panel forwards the ID token of a fresh
/// login (`prompt=login`, `max_age=0`). Access tokens carry neither
/// `auth_time` nor `amr` at ZITADEL, so the ID token is the evidence.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StepUpConfig {
    /// Seconds since the staff member last authenticated at the IdP. At
    /// most [`StepUpConfig::MAX_AGE_CEILING`]; configuration may only lower it.
    #[serde(default = "StepUpConfig::default_max_age")]
    max_age_seconds: u64,
    /// One of these `amr` values must be present. Never empty, and only
    /// multi-factor methods ([`StepUpConfig::MFA_METHODS`]): MFA is mandatory.
    #[serde(default = "StepUpConfig::default_amr")]
    required_amr: Vec<String>,
}

impl StepUpConfig {
    /// Hard ceiling for the age of the step-up login.
    const MAX_AGE_CEILING: u64 = 600;
    /// RFC 8176 methods that prove a factor beyond the password.
    const MFA_METHODS: &[&str] = &[
        "mfa", "otp", "hwk", "sms", "fpt", "face", "iris", "retina", "vbm",
    ];

    fn default_max_age() -> u64 {
        Self::MAX_AGE_CEILING
    }

    fn default_amr() -> Vec<String> {
        vec!["mfa".into()]
    }

    fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            (30..=Self::MAX_AGE_CEILING).contains(&self.max_age_seconds)
                && (1..=8).contains(&self.required_amr.len())
                && self
                    .required_amr
                    .iter()
                    .all(|value| Self::MFA_METHODS.contains(&value.as_str())),
            "operator step_up needs max_age_seconds between 30 and 600 and required_amr \
             naming MFA methods ({})",
            Self::MFA_METHODS.join(", ")
        );
        Ok(())
    }

    fn accepts(&self, claims: &Claims, subject: &str, client: &str, now: u64) -> bool {
        let fresh = claims.auth_time.is_some_and(|at| {
            at <= now.saturating_add(5) && now.saturating_sub(at) <= self.max_age_seconds
        });
        let mfa = claims
            .amr
            .as_ref()
            .is_some_and(|amr| amr.iter().any(|value| self.required_amr.contains(value)));
        // An ID token issued to the operator client, not an access token. The
        // audience alone may list other clients, so azp must name ours.
        let id_token =
            claims.scope.is_none() && claims.act.is_none() && claims.azp.as_deref() == Some(client);
        claims.sub == subject && fresh && mfa && id_token
    }
}

impl Default for StepUpConfig {
    fn default() -> Self {
        Self {
            max_age_seconds: Self::default_max_age(),
            required_amr: Self::default_amr(),
        }
    }
}

/// Header carrying the step-up ID token from the operator panel.
pub const STEP_UP_HEADER: &str = "x-spitzli-step-up";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OperatorIdentityConfig {
    iam_installation: Option<String>,
    identity_api_audience: Option<String>,
    issuer: String,
    audience: String,
    client_id: String,
    userinfo_url: String,
    subjects: Vec<String>,
    required_userinfo_claim: Option<UserInfoClaim>,
    #[serde(default)]
    step_up: StepUpConfig,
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
        // Operator membership never implies customer membership in managed IAM.
        if self.iam_installation.is_some() {
            return Ok(None);
        }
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
    /// Also admit accounts whose `required_userinfo_claim` names a provider
    /// organization the Core links or invited (`account_organization_admitted`).
    #[serde(default)]
    admit_linked_organizations: bool,
}

struct ProductIdentity {
    verifier: Verifier,
    api: String,
    api_clients: Vec<String>,
    mcp: String,
    accounts: Option<AccountIdentityConfig>,
    onboarding: Option<AccountIdentityConfig>,
    delegated_mcp_client: Option<String>,
    operator_audience: Option<String>,
    staff_accounts: Option<StaffAccountAdmission>,
    admission: Option<Arc<dyn OrganizationStore>>,
}

struct Verifier {
    issuer: String,
    discovery: Url,
    http: reqwest::Client,
    keys: JwksCache,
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
    #[serde(default)]
    auth_time: Option<u64>,
    #[serde(default)]
    amr: Option<Vec<String>>,
}

impl Claims {
    fn for_product_client(&self, audience: &str, clients: &[String]) -> bool {
        let Some(client) = self.client_id.as_deref().or(self.azp.as_deref()) else {
            return false;
        };
        clients.iter().any(|allowed| client == allowed)
            && self.azp.as_deref().is_none_or(|azp| azp == client)
            && self.act.is_none()
            && self.aud.only_resource_and_client(audience, client)
    }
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

    fn only_resource_and_client(&self, audience: &str, client: &str) -> bool {
        self.only_permitted(audience, client, None)
    }

    fn only_permitted(&self, audience: &str, client: &str, identity_api: Option<&str>) -> bool {
        self.contains(audience)
            && match self {
                Self::Single(_) => true,
                Self::Multiple(values) => values.iter().all(|value| {
                    value == audience || value == client || identity_api == Some(value.as_str())
                }),
            }
    }
}

impl Identity {
    pub fn new(
        issuer: String,
        api: String,
        mcp: String,
        cache: Arc<dyn Cache>,
    ) -> anyhow::Result<Self> {
        Self::new_with_accounts(issuer, api, mcp, cache, None, None, None)
    }

    pub fn new_with_accounts(
        issuer: String,
        api: String,
        mcp: String,
        cache: Arc<dyn Cache>,
        accounts: Option<AccountIdentityConfig>,
        delegated_mcp_client: Option<String>,
        operator: Option<&OperatorIdentityConfig>,
    ) -> anyhow::Result<Self> {
        anyhow::ensure!(
            !api.is_empty() && !mcp.is_empty() && api != mcp,
            "configure distinct API and MCP audiences"
        );
        let verifier = Verifier::new(issuer, cache)?;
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
            api_clients: Vec::new(),
            mcp,
            accounts,
            onboarding: None,
            delegated_mcp_client,
            operator_audience,
            staff_accounts,
            admission: None,
        })))
    }

    pub fn with_onboarding(
        mut self,
        profile: Option<AccountIdentityConfig>,
        operator: Option<&OperatorIdentityConfig>,
    ) -> anyhow::Result<Self> {
        if let Some(profile) = &profile {
            self.0.verifier.validate_profile(profile)?;
            let overlaps = |value: &str| {
                value == self.0.api
                    || value == self.0.mcp
                    || self
                        .0
                        .accounts
                        .as_ref()
                        .is_some_and(|p| value == p.audience || value == p.client_id)
                    || self.0.api_clients.iter().any(|id| id == value)
                    || self.0.delegated_mcp_client.as_deref() == Some(value)
                    || operator.is_some_and(|p| value == p.audience || value == p.client_id)
            };
            anyhow::ensure!(
                !overlaps(&profile.audience) && !overlaps(&profile.client_id),
                "onboarding requires its own client and resource audience"
            );
        }
        Arc::get_mut(&mut self.0)
            .ok_or_else(|| anyhow::anyhow!("configure onboarding before sharing identity"))?
            .onboarding = profile;
        Ok(self)
    }

    /// The store that decides `admit_linked_organizations`; without it only the
    /// home organization and staff are admitted.
    pub fn with_admission(mut self, store: Arc<dyn OrganizationStore>) -> anyhow::Result<Self> {
        Arc::get_mut(&mut self.0)
            .ok_or_else(|| anyhow::anyhow!("configure admission before sharing identity"))?
            .admission = Some(store);
        Ok(self)
    }

    pub(crate) async fn onboarding_account(&self, headers: &HeaderMap) -> Result<AccountActor> {
        let profile = self.0.onboarding.as_ref().ok_or(FailureCode::Forbidden)?;
        self.verified_profile(headers, profile, false).await
    }

    pub fn with_api_clients(
        mut self,
        clients: Vec<String>,
        operator: Option<&OperatorIdentityConfig>,
    ) -> anyhow::Result<Self> {
        anyhow::ensure!(
            clients.len() <= 32,
            "configure at most 32 product API clients"
        );
        let mut unique = std::collections::BTreeSet::new();
        for client in &clients {
            anyhow::ensure!(
                (1..=256).contains(&client.len())
                    && client.bytes().all(|byte| byte.is_ascii_graphic())
                    && ![self.0.api.as_str(), self.0.mcp.as_str()].contains(&client.as_str())
                    && self.0.accounts.as_ref().is_none_or(
                        |profile| client != &profile.client_id && client != &profile.audience
                    )
                    && self.0.delegated_mcp_client.as_ref() != Some(client)
                    && operator.is_none_or(
                        |profile| client != &profile.client_id && client != &profile.audience
                    )
                    && unique.insert(client.as_str()),
                "product API clients must be unique and separate from account, MCP and operator credentials"
            );
        }
        Arc::get_mut(&mut self.0)
            .ok_or_else(|| {
                anyhow::anyhow!("configure product API clients before sharing identity")
            })?
            .api_clients = clients;
        Ok(self)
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
        if !mcp
            && !verifier.api_clients.is_empty()
            && !claims.for_product_client(audience, &verifier.api_clients)
        {
            return Err(FailureCode::Unauthenticated.into());
        }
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
        let profile = self.0.accounts.as_ref().ok_or(FailureCode::Forbidden)?;
        self.verified_profile(headers, profile, !registering).await
    }

    async fn verified_profile(
        &self,
        headers: &HeaderMap,
        profile: &AccountIdentityConfig,
        allow_staff: bool,
    ) -> Result<AccountActor> {
        let verifier = &self.0;
        let auth = headers
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok());
        let token = bearer_token(auth)?;
        let claims = self.verify_token(token, &profile.audience).await?;
        if self
            .0
            .onboarding
            .as_ref()
            .is_some_and(|p| p.audience == profile.audience)
            && !claims
                .aud
                .only_resource_and_client(&profile.audience, &profile.client_id)
        {
            return Err(FailureCode::Unauthenticated.into());
        }
        let info = verifier
            .verifier
            .verify_userinfo(profile, token, &claims)
            .await?;
        let organization = profile
            .required_userinfo_claim
            .as_ref()
            .and_then(|home| info.additional.get(&home.name))
            .and_then(serde_json::Value::as_str)
            .filter(|id| valid_profile_value(id))
            .map(str::to_owned);
        if profile
            .required_userinfo_claim
            .as_ref()
            .is_some_and(|home| !home.matches(&info))
        {
            let admitted_staff = allow_staff
                && verifier.staff_accounts.as_ref().is_some_and(|staff| {
                    staff.subjects.contains(&claims.sub) && staff.home.matches(&info)
                });
            // Customers of linked or invited provider organizations; never for
            // self-service registration or onboarding (allow_staff is false there).
            let admitted_customer = match (&verifier.admission, &organization) {
                (Some(store), Some(id))
                    if allow_staff && profile.admit_linked_organizations && !admitted_staff =>
                {
                    store
                        .account_organization_admitted(&verifier.verifier.issuer, id)
                        .await?
                }
                _ => false,
            };
            if !admitted_staff && !admitted_customer {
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
        Ok(AccountActor::new(actor, info.email).with_organization(organization))
    }

    async fn verify_token(&self, token: &str, audience: &str) -> Result<Claims> {
        let claims = self.0.verifier.verify_token(token, audience).await?;
        let other_resource = [&self.0.api, &self.0.mcp]
            .into_iter()
            .chain(
                self.0
                    .accounts
                    .iter()
                    .chain(&self.0.onboarding)
                    .map(|profile| &profile.audience),
            )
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
    pub fn new(config: OperatorIdentityConfig, cache: Arc<dyn Cache>) -> anyhow::Result<Self> {
        let verifier = Verifier::new(config.issuer, cache)?;
        let profile = AccountIdentityConfig {
            audience: config.audience,
            client_id: config.client_id,
            userinfo_url: config.userinfo_url,
            required_userinfo_claim: config.required_userinfo_claim,
            self_service_registration: false,
            admit_linked_organizations: false,
        };
        verifier.validate_profile(&profile)?;
        config.step_up.validate()?;
        anyhow::ensure!(
            config
                .identity_api_audience
                .as_deref()
                .is_none_or(|id| !id.is_empty()
                    && id.len() <= 20
                    && id.bytes().all(|c| c.is_ascii_digit())
                    && id != profile.audience
                    && id != profile.client_id),
            "invalid identity API project"
        );
        if let Some(id) = &config.iam_installation {
            anyhow::ensure!(
                id.len() <= 19
                    && !id.is_empty()
                    && !id.starts_with('0')
                    && id.bytes().all(|b| b.is_ascii_digit())
                    && profile
                        .required_userinfo_claim
                        .as_ref()
                        .is_some_and(UserInfoClaim::is_valid),
                "managed operator IAM requires installation ID and staff home claim"
            );
        }
        Ok(Self(Arc::new(StaffIdentity {
            iam_installation: config.iam_installation,
            identity_api_audience: config.identity_api_audience,
            verifier,
            profile,
            subjects: staff_subjects(&config.subjects)?,
            step_up: config.step_up,
        })))
    }

    /// The issuer and the staff subject allowlist; config-serve revokes
    /// viewer grants of staff that left it (ADR 0010).
    pub fn allowlist(&self) -> (&str, Vec<String>) {
        (
            &self.0.verifier.issuer,
            self.0.subjects.iter().cloned().collect(),
        )
    }

    /// Verify the step-up ID token for an already authorized staff member:
    /// issued by the same IdP to the operator client, for the same subject,
    /// with a recent `auth_time` and a required `amr`. Absent claims fail.
    pub(crate) async fn step_up(&self, headers: &HeaderMap, staff_subject: &str) -> Result<()> {
        let staff = &self.0;
        let token = headers
            .get(STEP_UP_HEADER)
            .and_then(|value| value.to_str().ok())
            .filter(|value| (1..=12_288).contains(&value.len()))
            .ok_or(FailureCode::Forbidden)?;
        let claims = staff
            .verifier
            .verify_token(token, &staff.profile.client_id)
            .await
            .map_err(|error| match error.code {
                FailureCode::Unavailable => error,
                _ => FailureCode::Forbidden.into(),
            })?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| FailureCode::Unavailable)?
            .as_secs();
        if !staff
            .step_up
            .accepts(&claims, staff_subject, &staff.profile.client_id, now)
        {
            return Err(FailureCode::Forbidden.into());
        }
        Ok(())
    }

    pub fn iam_scope(&self) -> Option<(&str, &str, serde_json::Value)> {
        let home = self.0.profile.required_userinfo_claim.as_ref()?;
        Some((
            self.0.iam_installation.as_deref()?,
            &self.0.verifier.issuer,
            serde_json::json!({"claim":home.name,"value":home.value,"client":self.0.profile.client_id,"audience":self.0.profile.audience}),
        ))
    }

    pub(crate) async fn verified_staff(
        &self,
        headers: &HeaderMap,
    ) -> Result<(IdentityBinding<'_>, Option<String>)> {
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
        if !claims.aud.only_permitted(
            &staff.profile.audience,
            &staff.profile.client_id,
            staff.identity_api_audience.as_deref(),
        ) {
            return Err(FailureCode::Unauthenticated.into());
        }
        if staff.iam_installation.is_none() && !staff.subjects.contains(&claims.sub) {
            return Err(FailureCode::Forbidden.into());
        }
        if claims.act.is_some()
            || claims
                .client_id
                .as_ref()
                .is_some_and(|id| id != &staff.profile.client_id)
            || claims
                .azp
                .as_ref()
                .is_some_and(|id| id != &staff.profile.client_id)
        {
            return Err(FailureCode::Unauthenticated.into());
        }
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
        let actor = IdentityBinding::owned(&staff.verifier.issuer, claims.sub)
            .map_err(|_| FailureCode::Unauthenticated)?;
        Ok((actor, info.email.filter(|_| info.email_verified)))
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
    fn new(issuer: String, cache: Arc<dyn Cache>) -> anyhow::Result<Self> {
        validate_issuer(&issuer)?;
        let discovery = Url::parse(&format!(
            "{}/.well-known/openid-configuration",
            issuer.trim_end_matches('/')
        ))?;
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let keys = JwksCache::new(cache, &issuer);
        Ok(Self {
            issuer,
            discovery,
            http,
            keys,
        })
    }

    fn validate_profile(&self, profile: &AccountIdentityConfig) -> anyhow::Result<()> {
        let userinfo = Url::parse(&profile.userinfo_url)?;
        anyhow::ensure!(
            valid_profile_value(&profile.audience)
                && valid_profile_value(&profile.client_id)
                && profile.audience != profile.client_id
                && (!(profile.self_service_registration || profile.admit_linked_organizations)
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
        self.keys
            .resolve(|| async {
                let discovery: Discovery = self.load(self.discovery.clone()).await?;
                let jwks = Url::parse(&discovery.jwks_uri).map_err(|_| FailureCode::Unavailable)?;
                if discovery.issuer != self.issuer
                    || !allowed_url(&jwks)
                    || jwks.origin() != self.discovery.origin()
                {
                    return Err(FailureCode::Unavailable.into());
                }
                self.load(jwks).await
            })
            .await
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

#[cfg(test)]
mod product_client_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn step_up_requires_a_recent_mfa_login_of_the_same_subject() {
        let config = StepUpConfig::default();
        let now = 10_000;
        let claim = |extra: serde_json::Value| {
            let mut input = json!({"sub": "staff", "exp": 20_000, "aud": "operator-client",
                "azp": "operator-client", "auth_time": now - 60, "amr": ["pwd", "mfa"]});
            input
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value::<Claims>(input).unwrap()
        };
        assert!(config.accepts(&claim(json!({})), "staff", "operator-client", now));
        for denied in [
            json!({"auth_time": null}),
            json!({"auth_time": now - 601}),
            json!({"auth_time": now + 60}),
            json!({"amr": null}),
            json!({"amr": ["pwd"]}),
            json!({"sub": "other"}),
            json!({"azp": "console-client"}),
            json!({"azp": null}),
            json!({"scope": "openid"}),
        ] {
            assert!(!config.accepts(&claim(denied), "staff", "operator-client", now));
        }
    }

    #[test]
    fn step_up_configuration_cannot_waive_mfa_or_extend_the_ceiling() {
        let config = |max_age_seconds: u64, amr: &[&str]| StepUpConfig {
            max_age_seconds,
            required_amr: amr.iter().map(|value| (*value).to_owned()).collect(),
        };
        assert!(StepUpConfig::default().validate().is_ok());
        assert!(config(300, &["otp", "hwk"]).validate().is_ok());
        for refused in [
            config(601, &["mfa"]),
            config(3600, &["mfa"]),
            config(29, &["mfa"]),
            config(300, &[]),
            config(300, &["pwd"]),
            config(300, &["mfa", "pwd"]),
        ] {
            assert!(refused.validate().is_err());
        }
    }

    #[test]
    fn product_access_requires_the_allowed_client_and_intended_audience() {
        let clients = vec!["cli-client".to_owned(), "console-client".to_owned()];
        let claim = |extra: serde_json::Value| {
            let mut input = json!({"sub": "principal", "exp": 1, "aud": "product"});
            input
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value::<Claims>(input).unwrap()
        };
        for allowed in [
            json!({"azp": "cli-client"}),
            json!({"client_id": "cli-client", "azp": "cli-client", "aud": ["product", "cli-client"]}),
            json!({"client_id": "console-client"}),
        ] {
            assert!(claim(allowed).for_product_client("product", &clients));
        }
        for denied in [
            json!({}),
            json!({"azp": "staff-client"}),
            json!({"client_id": "cli-client", "azp": "staff-client"}),
            json!({"azp": "cli-client", "aud": ["product", "staff"]}),
            json!({"azp": "cli-client", "aud": "staff"}),
            json!({"azp": "cli-client", "act": {"sub": "other"}}),
        ] {
            assert!(!claim(denied).for_product_client("product", &clients));
        }
    }
}

#[cfg(test)]
mod staff_audience_tests {
    use super::Audience;
    #[test]
    fn only_explicit_identity_api_can_accompany_the_required_resource() {
        let claims = Audience::Multiple(vec!["staff".into(), "client".into(), "123".into()]);
        assert!(!claims.only_resource_and_client("staff", "client"));
        assert!(claims.only_permitted("staff", "client", Some("123")));
        assert!(!claims.only_permitted("staff", "client", Some("456")));
        assert!(!claims.only_permitted("missing", "client", Some("123")));
    }
}
