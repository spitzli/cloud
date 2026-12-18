use std::collections::{BTreeMap, BTreeSet};

use super::installation_config::{Admin, authorize, reply, revision, versioned};
use crate::storage::installation_config::SaveError;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub use crate::domain::offering::Engine;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Specification {
    pub engine: Engine,
    pub sha256: String,
    pub plugins: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner: Option<String>,
}

impl Specification {
    pub fn pin(&self) -> String {
        hex::encode(Sha256::digest(
            serde_json::to_vec(self).expect("serializable SaaS plan"),
        ))
    }
}

#[derive(Default, Serialize)]
pub struct Catalog {
    pub runners: BTreeSet<String>,
    pub required: BTreeMap<String, String>,
    pub optional: BTreeMap<String, String>,
    pub fallback: Option<String>,
    #[serde(skip)]
    pub fallback_spec: Option<Specification>,
}

impl Catalog {
    pub fn permits(&self, plan: &Specification) -> bool {
        self.runners
            .contains(plan.runner.as_deref().unwrap_or("default"))
            && self
                .required
                .iter()
                .all(|(id, digest)| plan.plugins.get(id) == Some(digest))
            && plan.plugins.iter().all(|(id, digest)| {
                self.required.get(id).or_else(|| self.optional.get(id)) == Some(digest)
            })
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Change {
    Stage {
        engine: Engine,
        runner: String,
        plugins: Vec<String>,
        sha256: String,
        artifact: Option<String>,
    },
    Activate {
        pin: String,
    },
    Disable {},
}

pub(super) fn router() -> Router<Admin> {
    Router::new()
        .route("/v1/operator/saas", get(snapshot).put(change))
        .layer(DefaultBodyLimit::max(23 * 1024 * 1024))
}

fn document(admin: &Admin, mut value: Value, named_staff: bool) -> Response {
    let Some(rev) = value["revision"].as_i64() else {
        return reply(StatusCode::SERVICE_UNAVAILABLE, "invalid SaaS revision");
    };
    value["namedStaff"] = json!(named_staff);
    value["catalog"] = json!(admin.saas);
    value["engines"] = json!(["helm", "compose", "iac"]);
    if value["managed"] == false {
        value["active"] = json!(admin.saas.fallback);
        // File plans can be effective before import. Keep them out of the
        // staged catalog until their bundle is actually available.
        if let Some(spec) = &admin.saas.fallback_spec {
            value["fallbackSpec"] = json!(spec);
        }
    }
    versioned(rev, value)
}

async fn snapshot(State(admin): State<Admin>, headers: HeaderMap) -> Response {
    let named_staff = match authorize(&admin, &headers).await {
        Ok(actor) => actor.is_some(),
        Err(status) => return reply(status, "operator authentication rejected"),
    };
    match admin.settings.saas_control().await {
        Ok(value) => document(&admin, value, named_staff),
        Err(_) => reply(StatusCode::SERVICE_UNAVAILABLE, "SaaS settings unavailable"),
    }
}

async fn change(
    State(admin): State<Admin>,
    headers: HeaderMap,
    request: axum::extract::Request,
) -> Response {
    use axum::extract::FromRequest;
    let staff = match authorize(&admin, &headers).await {
        Ok(actor) => actor,
        Err(status) => return reply(status, "operator authentication rejected"),
    };
    let named_staff = staff.is_some();
    let Some(expected) = revision(&headers) else {
        return reply(StatusCode::PRECONDITION_REQUIRED, "send If-Match");
    };
    let Ok(Json(input)) = Json::<Change>::from_request(request, &()).await else {
        return reply(StatusCode::BAD_REQUEST, "invalid SaaS change");
    };
    let invalid = || {
        reply(
            StatusCode::BAD_REQUEST,
            "unknown runner, incompatible plugins or invalid bundle",
        )
    };
    let (operation, pin, plan) = match input {
        Change::Stage {
            engine,
            runner,
            plugins,
            sha256,
            artifact,
        } => {
            let mut selected = admin.saas.required.clone();
            for id in plugins {
                let Some(digest) = admin.saas.optional.get(&id) else {
                    return invalid();
                };
                if selected.insert(id, digest.clone()).is_some() {
                    return invalid();
                }
            }
            let spec = Specification {
                engine,
                sha256,
                plugins: selected,
                runner: (runner != "default").then_some(runner),
            };
            if !admin.saas.permits(&spec) || spec.sha256.len() != 64 {
                return invalid();
            }
            let bytes = if let Some(encoded) = artifact {
                let Ok(bytes) = STANDARD.decode(encoded) else {
                    return invalid();
                };
                if !(1..=16 * 1024 * 1024).contains(&bytes.len())
                    || hex::encode(Sha256::digest(&bytes)) != spec.sha256
                {
                    return invalid();
                }
                Some(bytes)
            } else {
                let Ok(current) = admin.settings.saas_control().await else {
                    return reply(StatusCode::SERVICE_UNAVAILABLE, "SaaS settings unavailable");
                };
                if !current["plans"]
                    .as_object()
                    .is_some_and(|plans| plans.values().any(|plan| plan["sha256"] == spec.sha256))
                {
                    return invalid();
                }
                None
            };
            ("stage", Some(spec.pin()), Some((json!(spec), bytes)))
        }
        Change::Activate { pin } => {
            let Ok(current) = admin.settings.saas_control().await else {
                return reply(StatusCode::SERVICE_UNAVAILABLE, "SaaS settings unavailable");
            };
            let Ok(spec) = serde_json::from_value::<Specification>(current["plans"][&pin].clone())
            else {
                return invalid();
            };
            if spec.pin() != pin || !admin.saas.permits(&spec) {
                return invalid();
            }
            ("activate", Some(pin), None)
        }
        Change::Disable {} => ("disable", None, None),
    };
    let Ok(id) = super::accounts::request_id() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match admin
        .settings
        .change_saas(
            Some(expected),
            operation,
            pin.as_deref(),
            plan.as_ref().map(|(spec, bytes)| (spec, bytes.as_deref())),
            &id,
            staff,
        )
        .await
    {
        Ok(mut value) => {
            value["pin"] = json!(pin);
            let mut response = document(&admin, value, named_staff);
            response
                .headers_mut()
                .insert("x-request-id", id.parse().expect("hex request id"));
            response
        }
        Err(SaveError::Stale) => reply(StatusCode::PRECONDITION_FAILED, "SaaS revision changed"),
        Err(SaveError::Conflict(_)) => reply(
            StatusCode::CONFLICT,
            "the active SaaS offering pins another plan; add an offering revision first",
        ),
        Err(_) => reply(StatusCode::SERVICE_UNAVAILABLE, "SaaS change failed"),
    }
}
