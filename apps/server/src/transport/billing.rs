//! Optional private operator gateway. Core makes the final entitlement decision.
mod dependencies;
use super::installation_config::{
    Admin, authorize, revision, service_credential, step_up, versioned,
};
use crate::storage::{InstallationStore, installation_config::SaveError};
use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, StatusCode as Status, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::{StreamExt, stream};
use plugin_server::auth::{self, InvocationContext};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    net::SocketAddr,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use wire::id::parse;

const DOWN: Status = Status::SERVICE_UNAVAILABLE;
const DENY: Status = Status::FORBIDDEN;
const BAD: Status = Status::UNPROCESSABLE_ENTITY;
#[derive(Clone)]
pub struct Gateway {
    dependencies: dependencies::Dependencies,
    endpoint: SocketAddr,
    installation: String,
    token: HeaderValue,
    client: reqwest::Client,
}
impl Gateway {
    pub fn from_env() -> anyhow::Result<Option<Self>> {
        let (Some(address), Some(id), Some(path)) = (
            env::var_os("CLOUD_BILLING_ADDRESS"),
            env::var_os("CLOUD_BILLING_INSTALLATION"),
            env::var_os("CLOUD_BILLING_TOKEN_FILE"),
        ) else {
            anyhow::ensure!(
                [
                    "CLOUD_BILLING_ADDRESS",
                    "CLOUD_BILLING_INSTALLATION",
                    "CLOUD_BILLING_TOKEN_FILE",
                    "CLOUD_BILLING_DEPENDENCIES_FILE"
                ]
                .iter()
                .all(|n| env::var_os(n).is_none()),
                "incomplete private billing binding"
            );
            return Ok(None);
        };
        let endpoint: SocketAddr = address.to_string_lossy().parse()?;
        let installation = id.to_string_lossy().into_owned();
        anyhow::ensure!(
            endpoint.ip().is_loopback() && endpoint.port() > 0 && parse(&installation).is_some(),
            "invalid billing installation or endpoint"
        );
        let mut token = HeaderValue::from_bytes(&service_credential(std::path::Path::new(&path))?)?;
        token.set_sensitive(true);
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(65))
            .build()?;
        Ok(Some(Self {
            dependencies: dependencies::Dependencies::from_env()?,
            endpoint,
            installation,
            token,
            client,
        }))
    }
}
pub(super) fn router() -> Router<Admin> {
    Router::new()
        .route("/v1/operator/billing/policy", get(read).put(save))
        .route("/v1/operator/billing/{action}", post(invoke))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    enabled: bool,
    installation_id: String,
    actions: BTreeSet<String>,
    grants: Vec<Grant>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    subscription: String,
    account: String,
    scope: String,
    scope_id: String,
    offer: String,
    offer_revision: u32,
    limits: BTreeMap<String, u64>,
}
impl Grant {
    fn controls_apps(&self) -> bool {
        self.scope == "project" && self.limits.contains_key("apps")
    }
}
impl Policy {
    fn valid(&self, installation: &str) -> bool {
        let mut ids = BTreeSet::new();
        let mut projects = BTreeSet::new();
        self.installation_id == installation
            && self.actions.iter().all(|a| {
                !a.is_empty()
                    && a.len() <= 64
                    && a.bytes().all(|c| c.is_ascii_lowercase() || c == b'_')
            })
            && self.grants.iter().all(|g| {
                ids.insert(&g.subscription)
                    && (!g.controls_apps()
                        || (projects.insert(&g.scope_id)
                            && self.actions.contains("entitlement")
                            && g.limits["apps"] <= i32::MAX as u64))
                    && parse(&g.subscription).is_some()
                    && parse(&g.account).is_some()
                    && parse(&g.scope_id).is_some()
                    && matches!(
                        g.scope.as_str(),
                        "organization" | "project" | "workspace" | "app"
                    )
                    && g.offer_revision > 0
                    && !g.offer.is_empty()
                    && g.limits.keys().all(|k| !k.is_empty() && k.len() <= 128)
            })
    }
    fn adjudicate(&self, id: &str, evidence: &Value, now: u64) -> Value {
        let denied = json!({"subscription":id,"granted":false,"limits":{}});
        let Some(g) = self.grants.iter().find(|g| g.subscription == id) else {
            return denied;
        };
        if !self.enabled
            || evidence["subscription"] != id
            || evidence["account"] != g.account
            || evidence["scope"] != g.scope
            || evidence["scope_id"] != g.scope_id
            || evidence["offer"] != g.offer
            || evidence["offer_revision"] != g.offer_revision
            || evidence["eligible"] != true
            || !matches!(
                evidence["status"].as_str(),
                Some("active" | "trial" | "past_due")
            )
            || evidence["valid_until"].as_u64().is_none_or(|t| t <= now)
        {
            return denied;
        }
        let limits: BTreeMap<_, _> = g
            .limits
            .iter()
            .filter_map(|(k, max)| evidence["limits"][k].as_u64().map(|n| (k, n.min(*max))))
            .collect();
        json!({"subscription":id,"account":g.account,"scope":g.scope,"scope_id":g.scope_id,"offer":g.offer,
 "offer_revision":g.offer_revision,"granted":true,"valid_until":evidence["valid_until"],"limits":limits})
    }
}
fn now() -> Result<u64, Status> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| DOWN)?
        .as_secs())
}
async fn read(State(admin): State<Admin>, headers: HeaderMap) -> Result<Response, Status> {
    authorize(&admin, &headers).await?.ok_or(DENY)?;
    let doc = admin.settings.billing_policy().await.map_err(|_| DOWN)?;
    Ok(versioned(doc["revision"].as_i64().ok_or(DOWN)?, doc))
}
async fn save(
    State(admin): State<Admin>,
    gateway: Option<Extension<Gateway>>,
    headers: HeaderMap,
    Json(policy): Json<Policy>,
) -> Result<Response, Status> {
    let staff = authorize(&admin, &headers).await?.ok_or(DENY)?;
    step_up(&admin, &headers, &staff).await?;
    let expected = revision(&headers).ok_or(Status::PRECONDITION_REQUIRED)?;
    let gateway = gateway.ok_or(DOWN)?.0;
    if !policy.valid(&gateway.installation) {
        return Err(BAD);
    }
    let request = super::accounts::request_id().map_err(|_| DOWN)?;
    let doc = admin
        .settings
        .change_billing_policy(expected, &json!(policy), &request, staff)
        .await
        .map_err(|e| match e {
            SaveError::Stale => Status::PRECONDITION_FAILED,
            _ => DOWN,
        })?;
    Ok(versioned(doc["revision"].as_i64().ok_or(DOWN)?, doc))
}
async fn invoke(
    State(admin): State<Admin>,
    gateway: Option<Extension<Gateway>>,
    headers: HeaderMap,
    Path(action): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, Status> {
    let staff = authorize(&admin, &headers).await?.ok_or(DENY)?;
    let gateway = gateway.ok_or(DOWN)?.0;
    let document = admin.settings.billing_policy().await.map_err(|_| DOWN)?;
    if document["policy"].is_null() {
        return Err(DENY);
    }
    let policy: Policy = serde_json::from_value(document["policy"].clone()).map_err(|_| DOWN)?;
    if !policy.valid(&gateway.installation) || !policy.enabled || !policy.actions.contains(&action)
    {
        return Err(DENY);
    }
    let request_id = super::accounts::request_id().map_err(|_| DOWN)?;
    if !gateway.dependencies.validate(&action, &body) {
        return Err(DENY);
    }
    let mut payload = forward(
        &gateway,
        &action,
        &body,
        &request_id,
        staff.issuer(),
        staff.subject(),
        "operator",
    )
    .await?;
    if action == "describe"
        && let Some(entries) = payload["available_providers"].as_array_mut()
    {
        entries.retain(|name| {
            name.as_str()
                .is_some_and(|alias| gateway.dependencies.permits(alias))
        });
    }
    if action == "entitlement" {
        let current = admin.settings.billing_policy().await.map_err(|_| DOWN)?;
        if current["revision"] != document["revision"] {
            return Err(Status::CONFLICT);
        }
        let subscription = body["subscription"].as_str().ok_or(BAD)?;
        payload = decision(
            admin.settings.as_ref(),
            &policy,
            document["revision"].as_i64().ok_or(DOWN)?,
            subscription,
            &payload,
        )
        .await?;
    }
    Ok((
        [
            (header::CACHE_CONTROL, "no-store"),
            (
                header::HeaderName::from_static("x-request-id"),
                request_id.as_str(),
            ),
        ],
        Json(payload),
    )
        .into_response())
}

async fn forward(
    gateway: &Gateway,
    action: &str,
    body: &Value,
    request_id: &str,
    issuer: &str,
    subject: &str,
    role: &str,
) -> Result<Value, Status> {
    let operation = body["operation_id"].as_str().unwrap_or_default();
    let permission = format!("billing.{action}");
    let context = InvocationContext {
        issuer: issuer.into(),
        subject: subject.into(),
        installation_id: gateway.installation.clone(),
        action: permission.clone(),
        scope: Some(auth::installation()),
        request_id: request_id.into(),
        expires_at_unix_seconds: now()? + 90,
        roles: vec![role.into()],
        permissions: std::iter::once(permission)
            .chain(
                gateway
                    .dependencies
                    .aliases()
                    .filter(|name| {
                        action != "change_plan"
                            || gateway.dependencies.supports(name, "change_plan")
                    })
                    .map(|name| format!("payment.{name}")),
            )
            .collect(),
        operation_id: operation.into(),
    };
    let mut outbound = HeaderMap::new();
    auth::attach_http(&mut outbound, &context)?;
    outbound.insert(header::AUTHORIZATION, gateway.token.clone());
    let mut result = gateway
        .client
        .post(format!("http://{}/v1/billing/{action}", gateway.endpoint))
        .headers(outbound)
        .json(body)
        .send()
        .await
        .map_err(|_| DOWN)?;
    let status = result.status();
    tracing::info!(%request_id,%action,%status,"operator billing dispatch");
    if !status.is_success() {
        return Err(if status.is_client_error() {
            status
        } else {
            DOWN
        });
    }
    let mut buffer = Vec::new();
    while let Some(bytes) = result.chunk().await.map_err(|_| DOWN)? {
        if buffer.len() + bytes.len() > 4 * 1024 * 1024 {
            return Err(DOWN);
        }
        buffer.extend_from_slice(&bytes);
    }
    serde_json::from_slice(&buffer).map_err(|_| DOWN)
}

async fn decision(
    store: &dyn InstallationStore,
    policy: &Policy,
    revision: i64,
    id: &str,
    payload: &Value,
) -> Result<Value, Status> {
    let result = policy.adjudicate(id, &payload["result"], now()?);
    let evidence = payload["revision"].as_i64().ok_or(DOWN)?;
    if policy
        .grants
        .iter()
        .any(|g| g.controls_apps() && g.subscription == id)
        && !store
            .persist_billing_decision(revision, evidence, id, &result)
            .await
            .map_err(|_| DOWN)?
    {
        return Err(Status::CONFLICT);
    }
    Ok(json!({"policy_revision":revision,"billing_revision":evidence,"result":result}))
}

/// The worker can only refresh subscription IDs explicitly pinned by staff.
/// Existing project ceilings continue to apply even with a valid decision.
pub async fn refresh(gateway: Gateway, store: Arc<dyn InstallationStore>) {
    let mut tick = tokio::time::interval(Duration::from_secs(30));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        if refresh_once(&gateway, store.as_ref()).await.is_err() {
            tracing::warn!("billing entitlement refresh deferred")
        }
    }
}

async fn refresh_once(gateway: &Gateway, store: &dyn InstallationStore) -> Result<(), Status> {
    let doc = store.billing_policy().await.map_err(|_| DOWN)?;
    if doc["policy"].is_null() {
        return Ok(());
    }
    let policy: Policy = serde_json::from_value(doc["policy"].clone()).map_err(|_| DOWN)?;
    let revision = doc["revision"].as_i64().ok_or(DOWN)?;
    if !policy.enabled || !policy.valid(&gateway.installation) {
        return Ok(());
    }
    let policy = &policy;
    let ids = policy
        .grants
        .iter()
        .filter(|g| g.controls_apps())
        .map(|g| g.subscription.clone())
        .collect::<Vec<_>>();
    stream::iter(ids)
        .for_each_concurrent(8, |id| async move {
            let Ok(request) = super::accounts::request_id() else {
                return;
            };
            let input = json!({"subscription":id});
            let response = tokio::time::timeout(
                Duration::from_secs(8),
                forward(
                    gateway,
                    "entitlement",
                    &input,
                    &request,
                    "http://127.0.0.1",
                    "billing-refresh",
                    "service",
                ),
            )
            .await;
            if let Ok(Ok(payload)) = response
                && decision(store, policy, revision, &id, &payload)
                    .await
                    .is_ok()
            {
                return;
            }
            tracing::warn!(request_id=%request,"billing decision not refreshed");
        })
        .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn entitlement_is_pinned_and_capped() {
        let mut p:Policy=serde_json::from_value(json!({"installation_id":"123","enabled":true,"actions":["entitlement"],"grants":[
 {"subscription":"2","account":"3","scope":"project","scope_id":"4","offer":"pro","offer_revision":2,"limits":{"seats":3}}]})).unwrap();
        assert!(p.valid("123"));
        let evidence = json!({"subscription":"2","account":"3","scope":"project","scope_id":"4","offer":"pro","offer_revision":2,
 "limits":{"seats":8,"other":3},"eligible":true,"status":"active","valid_until":99});
        assert_eq!(
            p.adjudicate("2", &evidence, 98)["limits"],
            json!({"seats":3})
        );
        assert_eq!(p.adjudicate("2", &evidence, 99)["granted"], false);
        for field in [
            "subscription",
            "account",
            "scope",
            "scope_id",
            "offer",
            "offer_revision",
            "eligible",
            "status",
            "valid_until",
        ] {
            let mut other = evidence.clone();
            other[field] = Value::Null;
            assert_eq!(p.adjudicate("2", &other, 98)["granted"], false);
        }
        p.enabled = false;
        assert_eq!(p.adjudicate("2", &evidence, 98)["granted"], false);
    }
}
