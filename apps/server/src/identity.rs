use std::{
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use axum::http::{HeaderMap, header::AUTHORIZATION};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, jwk::JwkSet};
use reqwest::Url;
use serde::Deserialize;
use tokio::sync::Mutex;
use wire::cloud::FailureCode;

use crate::domain::{Error, Result};

#[derive(Clone)]
pub struct Actor {
    pub issuer: String,
    pub subject: String,
    pub expiry: u64,
    pub scopes: Option<Vec<String>>,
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

#[derive(Clone)]
pub struct Identity(Arc<Verifier>);

struct Verifier {
    issuer: String,
    api: String,
    mcp: String,
    discovery: Url,
    http: reqwest::Client,
    keys: Mutex<Option<(Instant, JwkSet)>>,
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
    #[serde(default)]
    scope: Option<String>,
}

impl Identity {
    pub fn new(issuer: String, api: String, mcp: String) -> anyhow::Result<Self> {
        anyhow::ensure!(
            !api.is_empty() && !mcp.is_empty() && api != mcp,
            "configure distinct API and MCP audiences"
        );
        let discovery = Url::parse(&format!(
            "{}/.well-known/openid-configuration",
            issuer.trim_end_matches('/')
        ))?;
        let issuer_url = Url::parse(&issuer)?;
        anyhow::ensure!(
            allowed_url(&issuer_url) && issuer_url.query().is_none(),
            "issuer requires HTTPS or loopback"
        );
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self(Arc::new(Verifier {
            issuer,
            api,
            mcp,
            discovery,
            http,
            keys: Mutex::new(None),
        })))
    }

    pub fn issuer(&self) -> &str {
        &self.0.issuer
    }

    pub async fn header(&self, headers: &HeaderMap, mcp: bool) -> Result<Actor> {
        let auth = headers
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok());
        self.bearer(auth, mcp).await
    }

    pub async fn bearer(&self, auth: Option<&str>, mcp: bool) -> Result<Actor> {
        let token = auth
            .and_then(|value| value.strip_prefix("Bearer "))
            .filter(|value| (1..=12_288).contains(&value.len()))
            .ok_or(FailureCode::Unauthenticated)?;
        let header =
            jsonwebtoken::decode_header(token).map_err(|_| FailureCode::Unauthenticated)?;
        if header.alg != Algorithm::RS256 || header.kid.as_ref().is_none_or(|kid| kid.len() > 256) {
            return Err(FailureCode::Unauthenticated.into());
        }
        let kid = header.kid.ok_or(FailureCode::Unauthenticated)?;
        let verifier = &self.0;
        let key = verifier.key(&kid).await?;
        let mut rules = Validation::new(Algorithm::RS256);
        rules.leeway = 0;
        rules.validate_nbf = true;
        rules.set_audience(&[if mcp { &verifier.mcp } else { &verifier.api }]);
        rules.set_issuer(&[&verifier.issuer]);
        rules.set_required_spec_claims(&["sub", "exp", "iss", "aud"]);
        let claims = jsonwebtoken::decode::<Claims>(token, &key, &rules)
            .map_err(|_| FailureCode::Unauthenticated)?
            .claims;
        if claims.sub.is_empty() || claims.sub.len() > 256 {
            return Err(FailureCode::Unauthenticated.into());
        }
        let scopes = mcp.then(|| {
            claims
                .scope
                .unwrap_or_default()
                .split_ascii_whitespace()
                .map(str::to_owned)
                .collect()
        });
        Ok(Actor {
            issuer: verifier.issuer.clone(),
            subject: claims.sub,
            expiry: claims.exp,
            scopes,
        })
    }
}

impl Verifier {
    async fn key(&self, kid: &str) -> Result<DecodingKey> {
        let mut cache = self.keys.lock().await;
        if cache
            .as_ref()
            .is_none_or(|(time, _)| time.elapsed() >= Duration::from_secs(30))
        {
            let discovery: Discovery = self.load(self.discovery.clone()).await?;
            let jwks = Url::parse(&discovery.jwks_uri).map_err(|_| FailureCode::Unavailable)?;
            if discovery.issuer != self.issuer
                || !allowed_url(&jwks)
                || jwks.origin() != self.discovery.origin()
            {
                return Err(FailureCode::Unavailable.into());
            }
            let keys = self.load(jwks).await?;
            *cache = Some((Instant::now(), keys));
        }
        let key = cache
            .as_ref()
            .and_then(|(_, set)| set.find(kid))
            .ok_or(FailureCode::Unauthenticated)?;
        DecodingKey::from_jwk(key).map_err(|_| Error::from(FailureCode::Unauthenticated))
    }

    async fn load<T: serde::de::DeserializeOwned>(&self, url: Url) -> Result<T> {
        let mut response = self
            .http
            .get(url)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|_| FailureCode::Unavailable)?;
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
}

fn allowed_url(url: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && (url.scheme() == "https"
            || (url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "[::1]"))))
}
