//! Installation operator: offerings, revisions and break-glass secret reveal.
use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, patch, post},
};
use serde::Deserialize;
use serde_json::{Value, json};

use std::sync::Arc;

use super::installation_config::{Admin, authorize, reply, step_up};
use crate::{
    domain::offering::OfferingSpec,
    identity::IdentityBinding,
    instances::{DeleteGrace, Keyring},
    storage::instances::{
        Activation, EditOutcome, NewOffering, OfferingEdit, OperatorReveal, OperatorSecretReveal,
        OperatorViewer, ResumeDelete,
    },
    transport::viewer,
};

/// `database_viewer` settings; `None` when the installation has no viewer.
type ViewerSettings = Option<Arc<viewer::Settings>>;

pub(super) fn router() -> Router<Admin> {
    Router::new()
        .route("/v1/operator/offerings", get(list).post(create))
        .route("/v1/operator/offerings/{offering}", patch(edit))
        .route(
            "/v1/operator/offerings/{offering}/revisions",
            post(add_revision),
        )
        .route(
            "/v1/operator/offerings/{offering}/revisions/{revision}/activate",
            post(activate),
        )
        .route("/v1/operator/instances", get(instances))
        .route("/v1/operator/instances/{instance}", get(instance))
        .route("/v1/operator/instances/{instance}/resume", post(resume))
        .route(
            "/v1/operator/instances/{instance}/secrets/{field}/reveal",
            post(reveal),
        )
        .route("/v1/operator/instances/{instance}/viewer", get(viewer))
        .route(
            "/v1/operator/instances/{instance}/viewer/grant",
            post(grant_viewer).delete(revoke_viewer),
        )
        .route(
            "/v1/operator/instances/{instance}/viewer/ticket",
            post(viewer_ticket),
        )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Filter {
    state: Option<String>,
    offering: Option<String>,
    organization: Option<String>,
    after: Option<String>,
    #[serde(rename = "pageSize")]
    page_size: Option<u32>,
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

/// Catalog changes and reveals are attributed to a named staff member; the
/// shared service token may only read.
async fn named_staff<'a>(
    admin: &'a Admin,
    headers: &HeaderMap,
) -> Result<IdentityBinding<'a>, Response> {
    require_staff(authorize(admin, headers).await)
}

fn require_staff(
    auth: Result<Option<IdentityBinding<'_>>, StatusCode>,
) -> Result<IdentityBinding<'_>, Response> {
    match auth {
        Ok(Some(staff)) => Ok(staff),
        Ok(None) => Err(reply(StatusCode::FORBIDDEN, "staff identity required")),
        Err(status) => Err(reply(status, "operator authentication rejected")),
    }
}

pub(super) fn fill_grace(item: &mut Value, grace: DeleteGrace) {
    if item["deleteAfter"].is_null() {
        let revision = item["deleteGraceSeconds"]
            .as_i64()
            .and_then(|n| i32::try_from(n).ok());
        item["deleteGraceSeconds"] = json!(grace.effective(revision));
    } else if item["deleteGraceSeconds"].is_null() {
        item.as_object_mut().unwrap().remove("deleteGraceSeconds");
    }
}

async fn list(
    State(admin): State<Admin>,
    Extension(grace): Extension<DeleteGrace>,
    headers: HeaderMap,
) -> Response {
    if let Err(status) = authorize(&admin, &headers).await {
        return reply(status, "operator authentication rejected");
    }
    match admin.settings.offerings().await {
        Ok(Value::Array(mut offerings)) => {
            for offering in &mut offerings {
                if let Some(revisions) = offering["revisions"].as_array_mut() {
                    for revision in revisions {
                        revision["deleteGraceSeconds"] =
                            revision["spec"]["lifecycle"]["delete_grace"].clone();
                        fill_grace(revision, grace);
                    }
                }
            }
            (
                [("cache-control", "no-store")],
                Json(json!({ "offerings": offerings })),
            )
                .into_response()
        }
        _ => unavailable(),
    }
}

async fn instances(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Extension(grace): Extension<DeleteGrace>,
    Query(filter): Query<Filter>,
) -> Response {
    if let Err(status) = authorize(&admin, &headers).await {
        return reply(status, "operator authentication rejected");
    }
    let parse = |value: Option<String>| match value.filter(|value| !value.is_empty()) {
        None => Some(None),
        Some(value) => wire::id::parse(&value).map(Some),
    };
    let (Some(organization), Some(after)) = (parse(filter.organization), parse(filter.after))
    else {
        return reply(StatusCode::BAD_REQUEST, "invalid filter");
    };
    let Ok(page) =
        spitzli_storage::pagination::PageRequest::new(after.unwrap_or(0), filter.page_size)
    else {
        return reply(StatusCode::BAD_REQUEST, "invalid pageSize");
    };
    let state = filter.state.filter(|value| !value.is_empty());
    let offering = filter.offering.filter(|value| !value.is_empty());
    if state.as_ref().is_some_and(|value| value.len() > 16)
        || offering.as_ref().is_some_and(|value| value.len() > 48)
    {
        return reply(StatusCode::BAD_REQUEST, "invalid filter");
    }
    match admin
        .settings
        .operator_instances(
            state.as_deref(),
            offering.as_deref(),
            organization,
            page.after,
        )
        .await
    {
        Ok(Value::Array(mut items)) => {
            for item in &mut items {
                fill_grace(item, grace);
            }
            let next_cursor = (items.len() > page.size()).then(|| {
                items.truncate(page.size());
                items[page.size() - 1]["id"].clone()
            });
            (
                [("cache-control", "no-store")],
                Json(json!({ "items": items, "nextCursor": next_cursor })),
            )
                .into_response()
        }
        _ => unavailable(),
    }
}

async fn instance(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Extension(grace): Extension<DeleteGrace>,
    Path(instance): Path<String>,
) -> Response {
    if let Err(status) = authorize(&admin, &headers).await {
        return reply(status, "operator authentication rejected");
    }
    let Some(instance) = wire::id::parse(&instance) else {
        return reply(StatusCode::NOT_FOUND, "unknown instance");
    };
    match admin.settings.operator_instance(instance).await {
        Ok(Some(mut detail)) => {
            fill_grace(&mut detail, grace);
            ([("cache-control", "no-store")], Json(detail)).into_response()
        }
        Ok(None) => reply(StatusCode::NOT_FOUND, "unknown instance"),
        Err(_) => unavailable(),
    }
}

async fn resume(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Path(instance): Path<String>,
) -> Response {
    let staff = match named_staff(&admin, &headers).await {
        Ok(staff) => staff,
        Err(response) => return response,
    };
    let Some(instance) = wire::id::parse(&instance) else {
        return reply(StatusCode::NOT_FOUND, "unknown instance");
    };
    let Ok(request_id) = super::accounts::request_id() else {
        return unavailable();
    };
    match admin
        .settings
        .resume_instance_delete(instance, staff, &request_id)
        .await
    {
        Ok(ResumeDelete::Resumed) => {
            tracing::info!(instance, request_id, "operator resumed instance deletion");
            written(
                StatusCode::ACCEPTED,
                request_id,
                json!({ "id": instance.to_string() }),
            )
        }
        Ok(ResumeDelete::NotPaused) => reply(StatusCode::CONFLICT, "no paused deletion to resume"),
        Ok(ResumeDelete::Missing) => reply(StatusCode::NOT_FOUND, "unknown instance"),
        Ok(ResumeDelete::PermissionDenied) => {
            tracing::warn!(instance, request_id, "instance resume permission denied");
            reply(
                StatusCode::SERVICE_UNAVAILABLE,
                "resume unavailable: check config-service EXECUTE grant on operator_resume_instance_delete",
            )
        }
        Err(_) => unavailable(),
    }
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.chars().count() <= 100 && !name.chars().any(char::is_control)
}

fn valid_visibility(value: &str) -> bool {
    matches!(value, "operator_invite" | "catalog")
}

// Omission leaves a field unchanged. Explicit null is not a valid new value.
fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Edit {
    expected_version: i32,
    #[serde(default, deserialize_with = "present")]
    name: Option<String>,
    #[serde(default, deserialize_with = "present")]
    visibility: Option<String>,
    #[serde(default, deserialize_with = "present")]
    saas_mode: Option<bool>,
}

async fn edit(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Extension(keyring): Extension<Option<Arc<Keyring>>>,
    Path(offering): Path<String>,
    Json(body): Json<Edit>,
) -> Response {
    let staff = match named_staff(&admin, &headers).await {
        Ok(staff) => staff,
        Err(response) => return response,
    };
    let Some(offering) = wire::id::parse(&offering) else {
        return reply(StatusCode::NOT_FOUND, "unknown offering");
    };
    let edit = OfferingEdit {
        expected_version: body.expected_version,
        name: body.name.as_deref().map(str::trim),
        visibility: body.visibility.as_deref(),
        saas_mode: body.saas_mode,
    };
    if edit.expected_version < 1
        || (edit.name.is_none() && edit.visibility.is_none() && edit.saas_mode.is_none())
        || edit.name.is_some_and(|name| !valid_name(name))
        || edit
            .visibility
            .is_some_and(|value| !valid_visibility(value))
    {
        return reply(StatusCode::BAD_REQUEST, "invalid offering edit");
    }
    let Ok(request_id) = super::accounts::request_id() else {
        return unavailable();
    };
    let (code, error) = match admin
        .settings
        .edit_offering(offering, &edit, staff, keyring.is_some(), &request_id)
        .await
    {
        Ok(EditOutcome::Updated(version)) => {
            return written(
                StatusCode::OK,
                request_id,
                json!({"id":offering.to_string(), "version":version}),
            );
        }
        Ok(EditOutcome::Unknown) => return reply(StatusCode::NOT_FOUND, "unknown offering"),
        Ok(EditOutcome::Stale) => ("offeringVersion", "reload the offering before editing"),
        Ok(EditOutcome::PlanActive) => (
            "saasPlanActive",
            "deactivate the SaaS plan first or enable a replacement offering",
        ),
        Ok(EditOutcome::PlanMissing) => ("saasPlan", "activate a SaaS plan first"),
        Ok(EditOutcome::PlanMismatch) => (
            "saasPlanMismatch",
            "activate a revision that pins the active SaaS plan",
        ),
        Ok(EditOutcome::KeyringMissing) => (
            "instanceSecrets",
            "configure instance_secrets in the config service",
        ),
        Ok(EditOutcome::SaasViewer) => {
            ("saasViewer", "a revision includes the database-viewer tool")
        }
        Err(error) => {
            tracing::error!(offering, request_id, %error, "offering edit failed");
            return unavailable();
        }
    };
    written(
        StatusCode::CONFLICT,
        request_id,
        json!({"code":code,"error":error}),
    )
}

async fn create(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Json(body): Json<Create>,
) -> Response {
    let staff = match named_staff(&admin, &headers).await {
        Ok(staff) => staff,
        Err(response) => return response,
    };
    let slug_ok = (1..=48).contains(&body.slug.len())
        && !body.slug.starts_with('-')
        && !body.slug.ends_with('-')
        && body
            .slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    let name = body.name.trim();
    if !slug_ok || !valid_name(name) || !valid_visibility(&body.visibility) {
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

fn invalid_spec(detail: String) -> Response {
    (
        StatusCode::BAD_REQUEST,
        [("cache-control", "no-store")],
        Json(json!({ "error": "invalid offering specification", "detail": detail })),
    )
        .into_response()
}

async fn add_revision(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Path(offering): Path<String>,
    Extension(grace): Extension<DeleteGrace>,
    Json(body): Json<Revision>,
) -> Response {
    let staff = match named_staff(&admin, &headers).await {
        Ok(staff) => staff,
        Err(response) => return response,
    };
    let Some(offering) = wire::id::parse(&offering) else {
        return reply(StatusCode::NOT_FOUND, "unknown offering");
    };
    let spec = match OfferingSpec::parse(body.spec) {
        Ok(spec) => spec,
        Err(error) => return invalid_spec(error),
    };
    if let Some(policy) = &spec.lifecycle
        && !(grace.min_seconds..=grace.max_seconds).contains(&policy.delete_grace)
    {
        return invalid_spec(format!(
            "lifecycle.delete_grace must be {}–{} seconds",
            grace.min_seconds, grace.max_seconds
        ));
    }
    if !admin.saas.runners.contains(&spec.target.runner) {
        return reply(StatusCode::BAD_REQUEST, "unknown runner");
    }
    // Owner policy (ADR 0010); migration 0066 refuses it again in PostgreSQL.
    let Ok(offerings) = admin.settings.offerings().await else {
        return unavailable();
    };
    let saas_mode = offerings.as_array().into_iter().flatten().any(|item| {
        item["id"].as_str() == Some(offering.to_string().as_str())
            && item["saasMode"] == Value::Bool(true)
    });
    if let Err(error) = spec.check_mode(saas_mode) {
        return (
            StatusCode::BAD_REQUEST,
            [("cache-control", "no-store")],
            Json(json!({ "error": "invalid offering specification", "detail": error })),
        )
            .into_response();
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
        Ok(Some(-2)) => reply(
            StatusCode::CONFLICT,
            "an existing field or generated ID changes kind, secrecy or type",
        ),
        Ok(Some(-3)) => reply(
            StatusCode::BAD_REQUEST,
            "SaaS-mode offerings cannot include the database-viewer tool",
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
    Extension(keyring): Extension<Option<Arc<Keyring>>>,
    Path((offering, revision)): Path<(String, i32)>,
) -> Response {
    let staff = match named_staff(&admin, &headers).await {
        Ok(staff) => staff,
        Err(response) => return response,
    };
    let Some(offering) = wire::id::parse(&offering) else {
        return reply(StatusCode::NOT_FOUND, "unknown offering revision");
    };
    let Ok(request_id) = super::accounts::request_id() else {
        return unavailable();
    };
    match admin
        .settings
        .activate_offering_revision(offering, revision, staff, keyring.is_some(), &request_id)
        .await
    {
        Ok(Activation::Activated) => written(
            StatusCode::OK,
            request_id,
            json!({ "offering": offering.to_string(), "activeRevision": revision }),
        ),
        Ok(Activation::Unknown) => reply(StatusCode::NOT_FOUND, "unknown offering revision"),
        Ok(Activation::PlanMismatch) => reply(
            StatusCode::CONFLICT,
            "a SaaS-mode revision must pin the active SaaS plan",
        ),
        Ok(Activation::KeyringMissing) => reply(
            StatusCode::CONFLICT,
            "a SaaS-mode offering needs the instance secret keyring (instance_secrets)",
        ),
        Ok(Activation::SaasViewer) => reply(
            StatusCode::BAD_REQUEST,
            "SaaS-mode offerings cannot include the database-viewer tool",
        ),
        Err(_) => unavailable(),
    }
}

async fn reveal(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Extension(keyring): Extension<Option<Arc<Keyring>>>,
    Extension(revealer): Extension<Option<Arc<dyn OperatorSecretReveal>>>,
    Path((instance, field)): Path<(String, String)>,
    Json(body): Json<Reveal>,
) -> Response {
    // Break-glass needs a named staff identity, never the shared service
    // token, and a fresh MFA login proven by the step-up ID token.
    let staff = match named_staff(&admin, &headers).await {
        Ok(staff) => staff,
        Err(response) => return response,
    };
    match step_up(&admin, &headers, &staff).await {
        Ok(()) => {}
        Err(StatusCode::FORBIDDEN) => {
            return (
                StatusCode::FORBIDDEN,
                [("cache-control", "no-store")],
                Json(json!({
                    "error": "re-authenticate with a fresh multi-factor login to reveal secrets",
                    "code": "reauthenticate",
                })),
            )
                .into_response();
        }
        Err(status) => return reply(status, "step-up verification unavailable"),
    }
    let Some(keyring) = keyring else {
        return reply(StatusCode::NOT_FOUND, "instance secrets are not configured");
    };
    let Some(revealer) = revealer else {
        return reply(
            StatusCode::SERVICE_UNAVAILABLE,
            "operator secret reveal is not configured (CLOUD_OPERATOR_REVEAL_DSN)",
        );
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
    match revealer
        .reveal_instance_secret(instance, &field, reason, staff, &*keyring, &request_id)
        .await
    {
        Ok(OperatorReveal::Value(value)) => written(
            StatusCode::OK,
            request_id,
            json!({ "field": field, "value": value }),
        ),
        Ok(OperatorReveal::Denied) => {
            reply(StatusCode::FORBIDDEN, "field policy denies operator reveal")
        }
        Ok(OperatorReveal::Deleting) => {
            reply(StatusCode::CONFLICT, "the instance is being deleted")
        }
        Ok(OperatorReveal::Missing) => reply(StatusCode::NOT_FOUND, "unknown instance secret"),
        Err(_) => {
            tracing::error!(instance, field, "operator instance secret reveal failed");
            unavailable()
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    reason: String,
}

/// Whether the step-up proved a fresh MFA login. Only a definitive 403 means
/// no; a step-up outage (5xx) is no verdict and must not reach the audit.
fn mfa_verdict(step_up: Result<(), StatusCode>) -> Result<bool, StatusCode> {
    match step_up {
        Ok(()) => Ok(true),
        Err(StatusCode::FORBIDDEN) => Ok(false),
        Err(status) => Err(status),
    }
}

fn reauthenticate() -> Response {
    (
        StatusCode::FORBIDDEN,
        [("cache-control", "no-store")],
        Json(json!({
            "error": "re-authenticate with a fresh multi-factor login to open customer databases",
            "code": "reauthenticate",
        })),
    )
        .into_response()
}

/// Customer databases open only after a fresh multi-factor login (step-up).
async fn fresh_mfa(
    admin: &Admin,
    headers: &HeaderMap,
    staff: &IdentityBinding<'_>,
) -> Result<(), Response> {
    match mfa_verdict(step_up(admin, headers, staff).await) {
        Ok(true) => Ok(()),
        Ok(false) => Err(reauthenticate()),
        Err(status) => Err(reply(status, "step-up verification unavailable")),
    }
}

fn viewer_refused(outcome: OperatorViewer) -> Response {
    match outcome {
        OperatorViewer::Disabled => reply(
            StatusCode::CONFLICT,
            "the instance offers no database viewer",
        ),
        OperatorViewer::NotApproved => reply(
            StatusCode::FORBIDDEN,
            "the customer organization has not allowed operator viewer access",
        ),
        OperatorViewer::NoGrant => reply(
            StatusCode::FORBIDDEN,
            "request viewer access with a reason first",
        ),
        OperatorViewer::Blocked => reply(
            StatusCode::FORBIDDEN,
            "the customer organization revoked your viewer access",
        ),
        _ => reply(StatusCode::NOT_FOUND, "unknown instance"),
    }
}

async fn viewer(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Path(instance): Path<String>,
) -> Response {
    if let Err(status) = authorize(&admin, &headers).await {
        return reply(status, "operator authentication rejected");
    }
    let Some(instance) = wire::id::parse(&instance) else {
        return reply(StatusCode::NOT_FOUND, "unknown instance");
    };
    match admin.settings.operator_instance_viewer(instance).await {
        Ok(Some(detail)) => ([("cache-control", "no-store")], Json(detail)).into_response(),
        Ok(None) => reply(StatusCode::NOT_FOUND, "unknown instance"),
        Err(_) => unavailable(),
    }
}

/// An 8-hour, customer-visible grant: named staff, a fresh MFA login, a
/// reason and the customer organization's approval.
async fn grant_viewer(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Path(instance): Path<String>,
    Json(body): Json<Grant>,
) -> Response {
    let staff = match named_staff(&admin, &headers).await {
        Ok(staff) => staff,
        Err(response) => return response,
    };
    // A step-up outage aborts before the audited grant: no false "no MFA".
    let mfa = match mfa_verdict(step_up(&admin, &headers, &staff).await) {
        Ok(mfa) => mfa,
        Err(status) => return reply(status, "step-up verification unavailable"),
    };
    let Some(instance) = wire::id::parse(&instance) else {
        return reply(StatusCode::NOT_FOUND, "unknown instance");
    };
    let reason = body.reason.trim();
    let valid =
        (1..=500).contains(&reason.chars().count()) && !reason.chars().any(char::is_control);
    let Ok(request_id) = super::accounts::request_id() else {
        return unavailable();
    };
    let outcome = admin
        .settings
        .operator_grant_instance_viewer(
            instance,
            if valid { reason } else { "" },
            staff,
            &request_id,
            mfa,
        )
        .await;
    if outcome.is_err() {
        return unavailable();
    }
    if !mfa {
        return reauthenticate();
    }
    if !valid {
        return reply(StatusCode::BAD_REQUEST, "a reason is required");
    }
    match outcome {
        Ok(OperatorViewer::Granted(grant)) => written(
            StatusCode::OK,
            request_id,
            json!({ "grant": grant.to_string() }),
        ),
        Ok(outcome) => viewer_refused(outcome),
        Err(_) => unavailable(),
    }
}

async fn revoke_viewer(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Path(instance): Path<String>,
) -> Response {
    let staff = match named_staff(&admin, &headers).await {
        Ok(staff) => staff,
        Err(response) => return response,
    };
    let Some(instance) = wire::id::parse(&instance) else {
        return reply(StatusCode::NOT_FOUND, "unknown instance");
    };
    let Ok(request_id) = super::accounts::request_id() else {
        return unavailable();
    };
    match admin
        .settings
        .operator_revoke_instance_viewer(instance, staff, &request_id)
        .await
    {
        Ok(revoked) => written(StatusCode::OK, request_id, json!({ "revoked": revoked })),
        Err(_) => unavailable(),
    }
}

/// One-time ticket for the staff member's grant, again after a fresh MFA
/// login; the panel navigates to the view origin top-level, never in a frame.
async fn viewer_ticket(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Extension(settings): Extension<ViewerSettings>,
    Path(instance): Path<String>,
) -> Response {
    let staff = match named_staff(&admin, &headers).await {
        Ok(staff) => staff,
        Err(response) => return response,
    };
    if let Err(response) = fresh_mfa(&admin, &headers, &staff).await {
        return response;
    }
    let Some(settings) = settings else {
        return reply(
            StatusCode::NOT_FOUND,
            "the database viewer is not configured",
        );
    };
    let Some(instance) = wire::id::parse(&instance) else {
        return reply(StatusCode::NOT_FOUND, "unknown instance");
    };
    let Ok((ticket, hash)) = viewer::token() else {
        return unavailable();
    };
    let Ok(request_id) = super::accounts::request_id() else {
        return unavailable();
    };
    match admin
        .settings
        .operator_instance_viewer_ticket(
            instance,
            &hash,
            &settings.origin(instance),
            staff,
            &request_id,
        )
        .await
    {
        Ok(OperatorViewer::Issued) => (
            [("cache-control", "no-store")],
            Json(viewer::ticket_url(&settings, instance, &ticket)),
        )
            .into_response(),
        Ok(outcome) => viewer_refused(outcome),
        Err(_) => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_credential_cannot_edit() {
        assert!(
            matches!(require_staff(Ok(None)), Err(response) if response.status()==StatusCode::FORBIDDEN)
        );
    }

    #[test]
    fn edit_requires_version_and_rejects_slug_and_nulls() {
        for invalid in [
            json!({"name":"New"}),
            json!({"expectedVersion":1,"slug":"new"}),
            json!({"expectedVersion":1,"saasMode":null}),
        ] {
            assert!(serde_json::from_value::<Edit>(invalid).is_err());
        }
        let edit: Edit =
            serde_json::from_value(json!({"expectedVersion":1,"saasMode":false})).unwrap();
        assert_eq!(edit.saas_mode, Some(false));
        assert!(edit.name.is_none() && edit.visibility.is_none());
    }

    #[test]
    fn only_a_definitive_403_records_missing_mfa() {
        assert_eq!(mfa_verdict(Ok(())), Ok(true));
        assert_eq!(mfa_verdict(Err(StatusCode::FORBIDDEN)), Ok(false));
        for outage in [
            StatusCode::SERVICE_UNAVAILABLE,
            StatusCode::GATEWAY_TIMEOUT,
            StatusCode::INTERNAL_SERVER_ERROR,
        ] {
            assert_eq!(mfa_verdict(Err(outage)), Err(outage));
        }
    }
}
