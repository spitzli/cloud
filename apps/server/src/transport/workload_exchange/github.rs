use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use jsonwebtoken::{
    Algorithm, DecodingKey, Validation, decode, decode_header,
    jwk::{AlgorithmParameters, JwkSet, KeyAlgorithm, KeyOperations, PublicKeyUse},
};
use serde::Deserialize;
use tokio::sync::Mutex;
use wire::cloud::FailureCode;

use crate::{
    cache::{JWKS_TTL, JwksCache, MemoryJwksCache},
    domain::Result,
    storage::postgres::workload_identity::{GITHUB_ISSUER, github_id},
};

const JWKS_URL: &str = "https://token.actions.githubusercontent.com/.well-known/jwks";
const MAX_JWKS_BYTES: usize = 64 * 1024;
const MAX_TOKEN_AGE_SECONDS: i64 = 300;

pub(super) struct Verifier {
    client: reqwest::Client,
    keys: MemoryJwksCache,
    refresh: Mutex<()>,
}

#[derive(Deserialize)]
pub(super) struct Claims {
    pub(super) sub: String,
    pub(super) exp: i64,
    pub(super) jti: String,
    pub(super) repository_owner_id: String,
    pub(super) repository_id: String,
    aud: String,
    iat: i64,
}

impl Verifier {
    pub(super) fn new() -> anyhow::Result<Self> {
        Ok(Self {
            client: reqwest::Client::builder()
                .https_only(true)
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(1))
                .timeout(Duration::from_secs(2))
                .build()?,
            keys: MemoryJwksCache::default(),
            refresh: Mutex::new(()),
        })
    }

    #[cfg(test)]
    pub(super) async fn with_test_keys(keys: Arc<JwkSet>) -> anyhow::Result<Self> {
        let verifier = Self::new()?;
        verifier
            .keys
            .put(GITHUB_ISSUER, keys, Duration::from_secs(60))
            .await;
        Ok(verifier)
    }

    pub(super) async fn verify(
        &self,
        assertion: &str,
        kid: &str,
        audience: &str,
    ) -> Result<Claims> {
        let keys = self.key_set().await?;
        let mut matching = keys
            .keys
            .iter()
            .filter(|key| key.common.key_id.as_deref() == Some(kid));
        let key = matching.next().ok_or(FailureCode::Unauthenticated)?;
        if matching.next().is_some()
            || !matches!(key.algorithm, AlgorithmParameters::RSA(_))
            || key
                .common
                .key_algorithm
                .is_some_and(|algorithm| algorithm != KeyAlgorithm::RS256)
            || key
                .common
                .public_key_use
                .as_ref()
                .is_some_and(|usage| *usage != PublicKeyUse::Signature)
            || key
                .common
                .key_operations
                .as_ref()
                .is_some_and(|ops| !ops.contains(&KeyOperations::Verify))
        {
            return Err(FailureCode::Unauthenticated.into());
        }
        let key = DecodingKey::from_jwk(key).map_err(|_| FailureCode::Unauthenticated)?;
        let mut rules = Validation::new(Algorithm::RS256);
        rules.leeway = 0;
        rules.validate_nbf = true;
        rules.set_audience(&[audience]);
        rules.set_issuer(&[GITHUB_ISSUER]);
        rules.set_required_spec_claims(&["sub", "exp", "nbf", "iss", "aud"]);
        let claims = decode::<Claims>(assertion, &key, &rules)
            .map_err(|_| FailureCode::Unauthenticated)?
            .claims;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| FailureCode::Unavailable)?
            .as_secs();
        let now = i64::try_from(now).map_err(|_| FailureCode::Unavailable)?;
        if claims.aud != audience
            || !(now - MAX_TOKEN_AGE_SECONDS..=now + 5).contains(&claims.iat)
            || claims.exp <= claims.iat
            || claims.exp > claims.iat + 600
            || !(1..=128).contains(&claims.jti.len())
            || !claims.jti.bytes().all(|byte| byte.is_ascii_graphic())
            || !github_id(&claims.repository_owner_id)
            || !github_id(&claims.repository_id)
            || !claims.sub.starts_with("repo:")
            || !(6..=255).contains(&claims.sub.len())
            || !claims
                .sub
                .bytes()
                .all(|byte| byte.is_ascii_graphic() && byte != b'*')
        {
            return Err(FailureCode::Unauthenticated.into());
        }
        Ok(claims)
    }

    async fn key_set(&self) -> Result<Arc<JwkSet>> {
        if let Some(keys) = self.keys.get(GITHUB_ISSUER).await {
            return Ok(keys);
        }
        let _refresh = self.refresh.lock().await;
        if let Some(keys) = self.keys.get(GITHUB_ISSUER).await {
            return Ok(keys);
        }
        let mut response = self
            .client
            .get(JWKS_URL)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|_| FailureCode::Unavailable)?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| FailureCode::Unavailable)?
        {
            if chunk.len() > MAX_JWKS_BYTES - bytes.len() {
                return Err(FailureCode::Unavailable.into());
            }
            bytes.extend_from_slice(&chunk);
        }
        let keys: JwkSet = serde_json::from_slice(&bytes).map_err(|_| FailureCode::Unavailable)?;
        if !(1..=64).contains(&keys.keys.len()) {
            return Err(FailureCode::Unavailable.into());
        }
        let keys = Arc::new(keys);
        self.keys.put(GITHUB_ISSUER, keys.clone(), JWKS_TTL).await;
        Ok(keys)
    }
}

pub(super) fn key_id(assertion: &str) -> Result<String> {
    if !(1..=12_288).contains(&assertion.len())
        || assertion.split('.').count() != 3
        || !assertion
            .split('.')
            .all(|segment| !segment.is_empty() && URL_SAFE_NO_PAD.decode(segment).is_ok())
    {
        return Err(FailureCode::Unauthenticated.into());
    }
    let header = decode_header(assertion).map_err(|_| FailureCode::Unauthenticated)?;
    if header.alg != Algorithm::RS256
        || header.crit.is_some()
        || header.jwk.is_some()
        || header.jku.is_some()
        || header.x5u.is_some()
    {
        return Err(FailureCode::Unauthenticated.into());
    }
    header
        .kid
        .filter(|kid| {
            (1..=256).contains(&kid.len()) && kid.bytes().all(|byte| byte.is_ascii_graphic())
        })
        .ok_or_else(|| FailureCode::Unauthenticated.into())
}
