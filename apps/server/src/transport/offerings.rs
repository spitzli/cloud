//! Installation operator: offerings, revisions and break-glass secret reveal.
use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};

use std::sync::Arc;

use super::installation_config::{Admin, authorize, reply};
use crate::{
    domain::offering::{OfferingSpec, secret_aad},
    instances::Keyring,
    storage::instances::{NewOffering, OperatorReveal, SecretSealer},
};

pub(super) fn router() -> Router<Admin> {
    Router::new()
        .route("/v1/operator/offerings", get(list).post(create))
        .route(
            "/v1/operator/offerings/{offering}/revisions",
            post(add_revision),
        )
        .route(
            "/v1/operator/offerings/{offering}/revisions/{revision}/activate",
            post(activate),
        )
        .route(
            "/v1/operator/instances/{instance}/secrets/{field}/reveal",
            post(reveal),
        )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Create {
    slug: String,
    name: String,
    visibility: String,
    #[serde(default)]
    saas_mode: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Revision {
    spec: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reveal {
    reason: String,
}

fn written(status: StatusCode, request_id: String, body: Value) -> Response {
    (
        status,
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", request_id),
        ],
        Json(body),
    )
        .into_response()
}

fn unavailable() -> Response {
    reply(StatusCode::SERVICE_UNAVAILABLE, "offerings unavailable")
}

async fn list(State(admin): State<Admin>, headers: HeaderMap) -> Response {
    if let Err(status) = authorize(&admin, &headers).await {
        return reply(status, "operator authentication rejected");
    }
    match admin.settings.offerings().await {
        Ok(offerings) => (
            [("cache-control", "no-store")],
            Json(json!({ "offerings": offerings })),
        )
            .into_response(),
        Err(_) => unavailable(),
    }
}

async fn create(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Json(body): Json<Create>,
) -> Response {
    let staff = match authorize(&admin, &headers).await {
        Ok(staff) => staff,
        Err(status) => return reply(status, "operator authentication rejected"),
    };
    let slug_ok = (1..=48).contains(&body.slug.len())
        && !body.slug.starts_with('-')
        && !body.slug.ends_with('-')
        && body
            .slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    let name = body.name.trim();
    if !slug_ok
        || name.is_empty()
        || name.chars().count() > 100
        || name.chars().any(char::is_control)
        || !matches!(body.visibility.as_str(), "operator_invite" | "catalog")
    {
        return reply(StatusCode::BAD_REQUEST, "invalid offering");
    }
    let Ok(request_id) = super::accounts::request_id() else {
        return unavailable();
    };
    let offering = NewOffering {
        slug: &body.slug,
        name,
        visibility: &body.visibility,
        saas_mode: body.saas_mode,
    };
    match admin
        .settings
        .create_offering(&offering, staff, &request_id)
        .await
    {
        Ok(Some(id)) => written(
            StatusCode::CREATED,
            request_id,
            json!({ "id": id.to_string() }),
        ),
        Ok(None) => reply(
            StatusCode::CONFLICT,
            "slug taken or another offering uses SaaS mode",
        ),
        Err(_) => unavailable(),
    }
}

async fn add_revision(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Path(offering): Path<String>,
    Json(body): Json<Revision>,
) -> Response {
    let staff = match authorize(&admin, &headers).await {
        Ok(staff) => staff,
        Err(status) => return reply(status, "operator authentication rejected"),
    };
    let Some(offering) = wire::id::parse(&offering) else {
        return reply(StatusCode::NOT_FOUND, "unknown offering");
    };
    let spec = match OfferingSpec::parse(body.spec) {
        Ok(spec) => spec,
        Err(error) => {
            return (
                StatusCode::BAD_REQUEST,
                [("cache-control", "no-store")],
                Json(json!({ "error": "invalid offering specification", "detail": error })),
            )
                .into_response();
        }
    };
    if !admin.saas.runners.contains(&spec.target.runner) {
        return reply(StatusCode::BAD_REQUEST, "unknown runner");
    }
    let Ok(canonical) = serde_json::to_value(&spec) else {
        return unavailable();
    };
    let Ok(request_id) = super::accounts::request_id() else {
        return unavailable();
    };
    match admin
        .settings
        .add_offering_revision(offering, &canonical, staff, &request_id)
        .await
    {
        Ok(Some(-1)) => reply(
            StatusCode::BAD_REQUEST,
            "deploy.plan is not a staged SaaS plan for this engine",
        ),
        Ok(Some(revision)) => written(
            StatusCode::CREATED,
            request_id,
            json!({ "offering": offering.to_string(), "revision": revision }),
        ),
        Ok(None) => reply(StatusCode::NOT_FOUND, "unknown offering"),
        Err(_) => unavailable(),
    }
}

async fn activate(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Path((offering, revision)): Path<(String, i32)>,
) -> Response {
    let staff = match authorize(&admin, &headers).await {
        Ok(staff) => staff,
        Err(status) => return reply(status, "operator authentication rejected"),
    };
    let Some(offering) = wire::id::parse(&offering) else {
        return reply(StatusCode::NOT_FOUND, "unknown offering revision");
    };
    let Ok(request_id) = super::accounts::request_id() else {
        return unavailable();
    };
    match admin
        .settings
        .activate_offering_revision(offering, revision, staff, &request_id)
        .await
    {
        Ok(true) => written(
            StatusCode::OK,
            request_id,
            json!({ "offering": offering.to_string(), "activeRevision": revision }),
        ),
        Ok(false) => reply(StatusCode::NOT_FOUND, "unknown offering revision"),
        Err(_) => unavailable(),
    }
}

async fn reveal(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Extension(keyring): Extension<Option<Arc<Keyring>>>,
    Path((instance, field)): Path<(String, String)>,
    Json(body): Json<Reveal>,
) -> Response {
    // Break-glass needs a named staff identity, never the shared service token.
    // TODO(step-up): require a fresh operator login (auth_time/acr) once the
    // operator identity stack exposes it; today any valid staff session passes.
    let staff = match authorize(&admin, &headers).await {
        Ok(Some(staff)) => staff,
        Ok(None) => return reply(StatusCode::FORBIDDEN, "staff identity required"),
        Err(status) => return reply(status, "operator authentication rejected"),
    };
    let Some(keyring) = keyring else {
        return reply(StatusCode::NOT_FOUND, "instance secrets are not configured");
    };
    let Some(instance) = wire::id::parse(&instance) else {
        return reply(StatusCode::NOT_FOUND, "unknown instance secret");
    };
    let reason = body.reason.trim();
    if !(1..=500).contains(&reason.chars().count()) || reason.chars().any(char::is_control) {
        return reply(StatusCode::BAD_REQUEST, "a reason is required");
    }
    let Ok(request_id) = super::accounts::request_id() else {
        return unavailable();
    };
    let (sealed, revision) = match admin
        .settings
        .reveal_instance_secret(instance, &field, reason, staff, &request_id)
        .await
    {
        Ok(OperatorReveal::Sealed { sealed, revision }) => (sealed, revision),
        Ok(OperatorReveal::Denied) => {
            return reply(StatusCode::FORBIDDEN, "field policy denies operator reveal");
        }
        Ok(OperatorReveal::Missing) => {
            return reply(StatusCode::NOT_FOUND, "unknown instance secret");
        }
        Err(_) => return unavailable(),
    };
    match keyring
        .open(&secret_aad(instance, &field, revision), &sealed)
        .ok()
        .and_then(|plain| String::from_utf8(plain).ok())
    {
        Some(value) => written(
            StatusCode::OK,
            request_id,
            json!({ "field": field, "value": value }),
        ),
        None => {
            tracing::error!(instance, field, "instance secret could not be opened");
            unavailable()
        }
    }
}
