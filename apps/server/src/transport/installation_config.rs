use std::{fs::File, io::Read as _, os::unix::fs::MetadataExt as _, path::Path, sync::Arc};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path as RoutePath, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use subtle::ConstantTimeEq as _;
use wire::cloud::FailureCode;

use crate::{
    extension::ExtensionContract,
    identity::{IdentityBinding, OperatorIdentity},
    storage::postgres::installation_config::{InstallationConfig, SaveError, Snapshot},
};

#[derive(Clone)]
pub(super) struct Admin {
    pub(super) settings: InstallationConfig,
    credential: Option<Arc<[u8]>>,
    operator: Option<OperatorIdentity>,
    plugin: Option<Arc<ExtensionContract>>,
    pub(super) identity_management: Option<crate::identity_management::IdentityManagement>,
}

pub fn operator_router(
    settings: InstallationConfig,
    token_file: Option<&Path>,
    operator: Option<OperatorIdentity>,
    plugin: Option<ExtensionContract>,
    identity_management: Option<crate::identity_management::IdentityManagement>,
) -> anyhow::Result<Router> {
    anyhow::ensure!(
        token_file.is_some() != operator.is_some(),
        "configure exactly one authentication mode: operator identity or service credential"
    );
    anyhow::ensure!(
        identity_management.is_none() || operator.is_some(),
        "identity management requires operator identity authentication"
    );
    let credential = token_file.map(service_credential).transpose()?;
    Ok(Router::new()
        .route("/v1/operator/config", get(snapshot).put(replace))
        .route(
            "/v1/operator/plugin/{instance}",
            get(plugin_snapshot).put(plugin_replace),
        )
        .merge(super::identity_settings::router())
        .layer(DefaultBodyLimit::max(128 * 1024))
        .with_state(Admin {
            settings,
            credential,
            operator,
            plugin: plugin.map(Arc::new),
            identity_management,
        }))
}

fn service_credential(token_file: &Path) -> anyhow::Result<Arc<[u8]>> {
    let file = File::open(token_file)?;
    let metadata = file.metadata()?;
    anyhow::ensure!(
        metadata.is_file()
            && metadata.uid() == rustix::process::geteuid().as_raw()
            && metadata.mode() & 0o077 == 0,
        "operator token file must be private and owned by the service user"
    );
    let mut token = String::new();
    file.take(1025).read_to_string(&mut token)?;
    let token = token.trim_end_matches(['\r', '\n']);
    anyhow::ensure!(
        (32..=1024).contains(&token.len()) && token.bytes().all(|byte| byte.is_ascii_graphic()),
        "operator token must contain 32–1024 non-whitespace ASCII bytes"
    );
    Ok(Arc::from(format!("Bearer {token}").into_bytes()))
}

pub(super) async fn authorize<'a>(
    admin: &'a Admin,
    headers: &HeaderMap,
) -> Result<Option<IdentityBinding<'a>>, StatusCode> {
    if let Some(credential) = &admin.credential
        && headers
            .get(header::AUTHORIZATION)
            .is_some_and(|value| credential.ct_eq(value.as_bytes()).into())
    {
        return Ok(None);
    }
    let staff = admin.operator.as_ref().ok_or(StatusCode::UNAUTHORIZED)?;
    match staff.authorize(headers).await {
        Ok(actor) => {
            tracing::debug!(
                staff_issuer = actor.issuer,
                staff_subject = actor.subject,
                "operator identity verified"
            );
            Ok(Some(actor))
        }
        Err(error) if error.code == FailureCode::Forbidden => {
            tracing::warn!("operator identity denied");
            Err(StatusCode::FORBIDDEN)
        }
        Err(error) if error.code == FailureCode::Unavailable => {
            Err(StatusCode::SERVICE_UNAVAILABLE)
        }
        Err(_) => Err(StatusCode::UNAUTHORIZED),
    }
}

async fn snapshot(State(admin): State<Admin>, headers: HeaderMap) -> Response {
    if let Err(status) = authorize(&admin, &headers).await {
        return reply(status, "operator authentication rejected");
    }
    match admin.settings.snapshot().await {
        Ok(snapshot) => document(snapshot),
        Err(_) => reply(StatusCode::SERVICE_UNAVAILABLE, "configuration unavailable"),
    }
}

async fn replace(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Json(value): Json<Value>,
) -> Response {
    let staff = match authorize(&admin, &headers).await {
        Ok(staff) => staff,
        Err(status) => return reply(status, "operator authentication rejected"),
    };
    let Some(expected) = revision(&headers) else {
        return reply(
            StatusCode::PRECONDITION_REQUIRED,
            "send the current quoted revision in If-Match",
        );
    };
    let Ok(request_id) = super::accounts::request_id() else {
        return reply(StatusCode::SERVICE_UNAVAILABLE, "configuration unavailable");
    };
    match admin
        .settings
        .replace(expected, value, &request_id, staff)
        .await
    {
        Ok(snapshot) => document(snapshot),
        Err(SaveError::Invalid) => reply(StatusCode::BAD_REQUEST, "invalid managed configuration"),
        Err(SaveError::Stale) => reply(
            StatusCode::PRECONDITION_FAILED,
            "configuration revision changed",
        ),
        Err(SaveError::BoundPlacement) => reply(
            StatusCode::CONFLICT,
            "configuration would change an existing file area placement",
        ),
        Err(_) => {
            tracing::warn!(%request_id, "operator configuration write failed");
            reply(StatusCode::SERVICE_UNAVAILABLE, "configuration unavailable")
        }
    }
}

fn revision(headers: &HeaderMap) -> Option<i64> {
    headers
        .get(header::IF_MATCH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            value
                .strip_prefix('"')?
                .strip_suffix('"')?
                .parse::<i64>()
                .ok()
        })
        .filter(|value| *value >= 0)
}

async fn plugin_snapshot(
    State(admin): State<Admin>,
    RoutePath(instance): RoutePath<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(status) = authorize(&admin, &headers).await {
        return reply(status, "operator authentication rejected");
    }
    let Some(plugin) = &admin.plugin else {
        return reply(StatusCode::NOT_FOUND, "plugin unavailable");
    };
    match admin
        .settings
        .plugin(plugin.permission(), plugin.manifest_sha256(), &instance)
        .await
    {
        Ok(Some(saved)) => match plugin.reference() {
            Ok(contract) => versioned(
                saved.revision,
                json!({
                    "contract":contract, "revision":saved.revision, "configuration":saved.configuration,
                }),
            ),
            Err(_) => reply(
                StatusCode::SERVICE_UNAVAILABLE,
                "plugin contract unavailable",
            ),
        },
        Ok(None) => reply(StatusCode::NOT_FOUND, "plugin unavailable"),
        Err(_) => reply(
            StatusCode::SERVICE_UNAVAILABLE,
            "plugin configuration unavailable",
        ),
    }
}

async fn plugin_replace(
    State(admin): State<Admin>,
    RoutePath(instance): RoutePath<String>,
    headers: HeaderMap,
    Json(value): Json<Value>,
) -> Response {
    let staff = match authorize(&admin, &headers).await {
        Ok(staff) => staff,
        Err(status) => return reply(status, "operator authentication rejected"),
    };
    let Some(plugin) = &admin.plugin else {
        return reply(StatusCode::NOT_FOUND, "plugin unavailable");
    };
    let Some(expected) = revision(&headers) else {
        return reply(
            StatusCode::PRECONDITION_REQUIRED,
            "send the current quoted revision in If-Match",
        );
    };
    let Ok(value) = plugin
        .configuration_message(&value)
        .and_then(|message| Ok(serde_json::to_value(message)?))
    else {
        return reply(
            StatusCode::BAD_REQUEST,
            "configuration does not match the pinned plugin descriptor",
        );
    };
    let Ok(request_id) = super::accounts::request_id() else {
        return reply(StatusCode::SERVICE_UNAVAILABLE, "configuration unavailable");
    };
    match admin
        .settings
        .update_plugin(
            (plugin.permission(), plugin.manifest_sha256(), &instance),
            expected,
            value,
            &request_id,
            staff,
        )
        .await
    {
        Ok(saved) => versioned(saved.revision, saved),
        Err(SaveError::Stale) => reply(
            StatusCode::PRECONDITION_FAILED,
            "plugin instance, approval or revision changed",
        ),
        Err(_) => reply(
            StatusCode::SERVICE_UNAVAILABLE,
            "plugin configuration unavailable",
        ),
    }
}

fn document(snapshot: Snapshot) -> Response {
    versioned(snapshot.revision, snapshot)
}

fn versioned(revision: i64, document: impl serde::Serialize) -> Response {
    (
        [
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::ETAG, format!("\"{revision}\"")),
        ],
        Json(document),
    )
        .into_response()
}

pub(super) fn reply(status: StatusCode, message: &'static str) -> Response {
    (
        status,
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "error":message })),
    )
        .into_response()
}
