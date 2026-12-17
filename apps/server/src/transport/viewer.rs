//! Database viewer (ADR 0010). Core hands out one-time tickets for the view
//! origin `https://<instance>.<views_domain>` and redeems and re-admits them
//! for the viewer plugin; the proxy itself belongs to the plugin. Console and
//! operator cookies never reach the view origin.
use std::{path::PathBuf, sync::Arc};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq as _;
use wire::cloud::FailureCode;

use super::{
    accounts::{Cursor, request_id},
    http::HttpResult,
    organizations::{id, read_response, write_response},
};
use crate::{identity::Identity, storage::AccountStore};

/// `database_viewer` in `cloud.yml`.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    /// Parent domain of the view origins, for example `views.example.eu`.
    pub views_domain: String,
    /// Bearer token of the viewer plugin for `/internal/v1/viewer/*` (api only).
    #[serde(default)]
    pub token_file: Option<PathBuf>,
}

/// Seconds a ticket stays redeemable; mirrors `issue_instance_viewer_ticket`.
pub const TICKET_SECONDS: u64 = 60;
/// Path on the view origin where the plugin redeems tickets.
pub const REDEEM_PATH: &str = "/.spitzli/redeem";

impl Settings {
    pub fn validate(&self) -> anyhow::Result<()> {
        let (host, port) = self
            .views_domain
            .split_once(':')
            .map_or((self.views_domain.as_str(), None), |(host, port)| {
                (host, Some(port))
            });
        let label = |label: &str| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        };
        anyhow::ensure!(
            host.len() <= 200
                && host.contains('.')
                && host.split('.').all(label)
                && port.is_none_or(|port| port.parse::<u16>().is_ok_and(|port| port > 0)),
            "database_viewer.views_domain must be a lower-case domain, optionally with a port"
        );
        Ok(())
    }

    pub fn resolve_paths(&mut self, directory: &std::path::Path) {
        if let Some(path) = &mut self.token_file {
            *path = directory.join(&*path);
        }
    }

    /// The view origin of one instance; tickets and sessions are bound to it.
    pub fn origin(&self, instance: i64) -> String {
        format!("https://{instance}.{}", self.views_domain)
    }
}

/// A fresh random token (43 characters) and the SHA-256 Core stores.
pub fn token() -> crate::domain::Result<(String, [u8; 32])> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| FailureCode::Unavailable)?;
    let token = URL_SAFE_NO_PAD.encode(random);
    let hash = Sha256::digest(token.as_bytes()).into();
    Ok((token, hash))
}

fn hash_of(token: &str) -> Option<[u8; 32]> {
    (token.len() == 43
        && URL_SAFE_NO_PAD
            .decode(token)
            .is_ok_and(|raw| raw.len() == 32))
    .then(|| Sha256::digest(token.as_bytes()).into())
}

/// Top-level navigation target with a fresh ticket.
pub fn ticket_url(settings: &Settings, instance: i64, ticket: &str) -> serde_json::Value {
    json!({
        "url": format!("{}{REDEEM_PATH}?ticket={ticket}", settings.origin(instance)),
        "expiresIn": TICKET_SECONDS,
    })
}

type Customer = (Arc<dyn AccountStore>, Identity, Arc<Settings>);

/// Organization members: viewer status, tickets, operator access and grants.
pub fn customer_router(
    store: Arc<dyn AccountStore>,
    identity: Identity,
    settings: Arc<Settings>,
) -> Router {
    let base = "/v1/account/organizations/{org}/instances/{instance}/viewer";
    Router::new()
        .route(base, get(status))
        .route(&format!("{base}/ticket"), post(ticket))
        .route(&format!("{base}/operator-access"), put(operator_access))
        .route(&format!("{base}/grants/{{grant}}"), delete(revoke))
        .route(&format!("{base}/blocks/{{grant}}"), delete(lift))
        .route(&format!("{base}/events"), get(events))
        .with_state((store, identity, settings))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Access {
    allowed: bool,
}

async fn status(
    State((store, identity, _)): State<Customer>,
    headers: HeaderMap,
    Path((org, instance)): Path<(String, String)>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let detail = store
        .instance_viewer(
            &actor,
            id(&org, "organization")?,
            id(&instance, "instance")?,
        )
        .await?;
    Ok(read_response(detail))
}

async fn ticket(
    State((store, identity, settings)): State<Customer>,
    headers: HeaderMap,
    Path((org, instance)): Path<(String, String)>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let instance = id(&instance, "instance")?;
    let correlation = request_id()?;
    let (ticket, hash) = token()?;
    store
        .instance_viewer_ticket(
            &actor,
            id(&org, "organization")?,
            instance,
            &hash,
            &settings.origin(instance),
            &correlation,
        )
        .await?;
    Ok(write_response(
        StatusCode::OK,
        correlation,
        Json(ticket_url(&settings, instance, &ticket)),
    ))
}

async fn operator_access(
    State((store, identity, _)): State<Customer>,
    headers: HeaderMap,
    Path((org, instance)): Path<(String, String)>,
    Json(body): Json<Access>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    store
        .set_instance_viewer_operator_access(
            &actor,
            id(&org, "organization")?,
            id(&instance, "instance")?,
            body.allowed,
            &correlation,
        )
        .await?;
    Ok(write_response(
        StatusCode::OK,
        correlation,
        Json(json!({ "operatorAccess": body.allowed })),
    ))
}

async fn revoke(
    State((store, identity, _)): State<Customer>,
    headers: HeaderMap,
    Path((org, instance, grant)): Path<(String, String, String)>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    store
        .revoke_instance_viewer_grant(
            &actor,
            id(&org, "organization")?,
            id(&instance, "instance")?,
            id(&grant, "grant")?,
            &correlation,
        )
        .await?;
    Ok(write_response(StatusCode::NO_CONTENT, correlation, ()))
}

/// Lift the block a revocation by an owner or admin left (owners and admins).
async fn lift(
    State((store, identity, _)): State<Customer>,
    headers: HeaderMap,
    Path((org, instance, grant)): Path<(String, String, String)>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    store
        .lift_instance_viewer_block(
            &actor,
            id(&org, "organization")?,
            id(&instance, "instance")?,
            id(&grant, "grant")?,
            &correlation,
        )
        .await?;
    Ok(write_response(StatusCode::NO_CONTENT, correlation, ()))
}

/// The complete viewer trail, oldest first, in pages of 50.
async fn events(
    State((store, identity, _)): State<Customer>,
    headers: HeaderMap,
    Path((org, instance)): Path<(String, String)>,
    Query(cursor): Query<Cursor>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    Ok(read_response(
        store
            .instance_viewer_events(
                &actor,
                id(&org, "organization")?,
                id(&instance, "instance")?,
                cursor.after()?,
            )
            .await?,
    ))
}

#[derive(Clone)]
struct Plugin {
    store: Arc<dyn AccountStore>,
    credential: Arc<[u8]>,
}

/// The viewer plugin redeems tickets and re-admits sessions with its own token.
pub fn internal_router(
    store: Arc<dyn AccountStore>,
    token_file: &std::path::Path,
) -> anyhow::Result<Router> {
    let credential = super::installation_config::service_credential(token_file)?;
    Ok(Router::new()
        .route("/internal/v1/viewer/redeem", post(redeem))
        .route("/internal/v1/viewer/admit", post(admit))
        .route("/internal/v1/viewer/end", post(end))
        .with_state(Plugin { store, credential }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Redeem {
    ticket: String,
    origin: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Session {
    session: String,
    origin: Option<String>,
}

fn plugin_authorized(plugin: &Plugin, headers: &HeaderMap) -> bool {
    headers
        .get(header::AUTHORIZATION)
        .is_some_and(|value| plugin.credential.ct_eq(value.as_bytes()).into())
}

fn refused(status: StatusCode) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")]).into_response()
}

async fn redeem(
    State(plugin): State<Plugin>,
    headers: HeaderMap,
    Json(body): Json<Redeem>,
) -> HttpResult<Response> {
    if !plugin_authorized(&plugin, &headers) {
        return Ok(refused(StatusCode::UNAUTHORIZED));
    }
    let Some(ticket) = hash_of(&body.ticket).filter(|_| body.origin.len() <= 300) else {
        return Ok(refused(StatusCode::FORBIDDEN));
    };
    let correlation = request_id()?;
    let (session, session_hash) = token()?;
    match plugin
        .store
        .redeem_viewer_ticket(&ticket, &body.origin, &session_hash, &correlation)
        .await?
    {
        Some(admitted) => {
            let mut body = serde_json::to_value(admitted).map_err(|_| FailureCode::Unavailable)?;
            body["session"] = session.into();
            Ok(write_response(StatusCode::OK, correlation, Json(body)))
        }
        None => Ok(refused(StatusCode::FORBIDDEN)),
    }
}

async fn admit(
    State(plugin): State<Plugin>,
    headers: HeaderMap,
    Json(body): Json<Session>,
) -> HttpResult<Response> {
    if !plugin_authorized(&plugin, &headers) {
        return Ok(refused(StatusCode::UNAUTHORIZED));
    }
    let (Some(session), Some(origin)) = (hash_of(&body.session), body.origin) else {
        return Ok(refused(StatusCode::FORBIDDEN));
    };
    match plugin.store.admit_viewer_session(&session, &origin).await? {
        Some(admitted) => Ok(read_response(admitted)),
        None => Ok(refused(StatusCode::FORBIDDEN)),
    }
}

async fn end(
    State(plugin): State<Plugin>,
    headers: HeaderMap,
    Json(body): Json<Session>,
) -> HttpResult<Response> {
    if !plugin_authorized(&plugin, &headers) {
        return Ok(refused(StatusCode::UNAUTHORIZED));
    }
    if let Some(session) = hash_of(&body.session) {
        plugin.store.end_viewer_session(&session).await?;
    }
    Ok(refused(StatusCode::NO_CONTENT))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(domain: &str) -> Settings {
        Settings {
            views_domain: domain.into(),
            token_file: None,
        }
    }

    #[test]
    fn view_origins_are_per_instance_subdomains() {
        let viewer = settings("views.example.eu");
        viewer.validate().unwrap();
        assert_eq!(viewer.origin(42), "https://42.views.example.eu");
        assert!(settings("views.example.eu:8443").validate().is_ok());
        for bad in [
            "localhost",
            "Views.example.eu",
            "views.example.eu/x",
            "a..b",
            "x.eu:0",
            "-a.eu",
        ] {
            assert!(settings(bad).validate().is_err(), "{bad}");
        }
    }

    #[test]
    fn tokens_are_random_and_hashed() {
        let (first, hash) = token().unwrap();
        let (second, _) = token().unwrap();
        assert_ne!(first, second);
        assert_eq!(hash_of(&first), Some(hash));
        assert_eq!(hash_of("short"), None);
        assert_eq!(hash_of(&"*".repeat(43)), None);
    }
}
