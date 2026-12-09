use std::time::Duration;

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};

use super::installation_config::{Admin, authorize, reply};
use crate::{
    identity::IdentityBinding,
    identity_management::{
        IdentityManagement, ManagementError, Selection, Setting, SettingsSnapshot,
    },
};

pub(super) fn router() -> Router<Admin> {
    Router::new()
        .route("/v1/operator/identity", get(catalog))
        .route(
            "/v1/operator/identity/{scope}/{group}",
            get(read).put(put).delete(reset),
        )
}

async fn staff<'a>(
    admin: &'a Admin,
    headers: &HeaderMap,
) -> Result<IdentityBinding<'a>, StatusCode> {
    let staff = authorize(admin, headers)
        .await?
        .ok_or(StatusCode::FORBIDDEN)?;
    if !backend(admin)?.permits(&staff) {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(staff)
}

fn backend(admin: &Admin) -> Result<&IdentityManagement, StatusCode> {
    admin
        .identity_management
        .as_ref()
        .ok_or(StatusCode::NOT_FOUND)
}

fn status(error: ManagementError) -> StatusCode {
    match error {
        ManagementError::Invalid => StatusCode::BAD_REQUEST,
        ManagementError::NotFound => StatusCode::NOT_FOUND,
        ManagementError::Rejected => StatusCode::UNPROCESSABLE_ENTITY,
        ManagementError::Uncertain | ManagementError::Provider => StatusCode::BAD_GATEWAY,
    }
}

fn rejected(status: StatusCode) -> Response {
    reply(
        status,
        match status {
            StatusCode::BAD_REQUEST => "invalid identity setting",
            StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED => "operator authentication rejected",
            StatusCode::NOT_FOUND => "identity settings unavailable for this scope",
            StatusCode::PRECONDITION_REQUIRED => "send the current quoted revision in If-Match",
            StatusCode::PRECONDITION_FAILED => "identity setting changed since opening it",
            StatusCode::CONFLICT => "another change to this identity setting is in progress",
            StatusCode::UNPROCESSABLE_ENTITY => "identity provider rejected the setting",
            _ => "identity setting unavailable or provider outcome unconfirmed",
        },
    )
}

fn document(snapshot: SettingsSnapshot) -> Response {
    let etag = format!("\"{}\"", snapshot.revision);
    (
        [
            (header::ETAG, etag),
            (header::CACHE_CONTROL, "no-store".to_owned()),
        ],
        Json(snapshot),
    )
        .into_response()
}

fn expected(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::IF_MATCH)?
        .to_str()
        .ok()?
        .strip_prefix('"')?
        .strip_suffix('"')
        .filter(|value| {
            value.len() == 64
                && value
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
}

async fn catalog(State(admin): State<Admin>, headers: HeaderMap) -> Response {
    if let Err(status) = staff(&admin, &headers).await {
        return rejected(status);
    }
    match backend(&admin) {
        Ok(provider) => match provider.catalog().await {
            Ok(catalog) => ([(header::CACHE_CONTROL, "no-store")], Json(catalog)).into_response(),
            Err(error) => rejected(status(error)),
        },
        Err(status) => rejected(status),
    }
}

async fn read(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Path((scope, group)): Path<(String, String)>,
    Query(choice): Query<Selection>,
) -> Response {
    if let Err(status) = staff(&admin, &headers).await {
        return rejected(status);
    }
    let provider = match backend(&admin) {
        Ok(provider) => provider,
        Err(status) => return rejected(status),
    };
    let setting = match provider.setting(&scope, &group, &choice) {
        Ok(setting) => setting,
        Err(error) => return rejected(status(error)),
    };
    match provider.read(&setting).await {
        Ok(snapshot) => document(snapshot),
        Err(error) => rejected(status(error)),
    }
}

async fn put(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Path(route): Path<(String, String)>,
    Query(choice): Query<Selection>,
    Json(patch): Json<Value>,
) -> Response {
    change(admin, headers, route, choice, Some(patch)).await
}

async fn reset(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Path(route): Path<(String, String)>,
    Query(choice): Query<Selection>,
) -> Response {
    change(admin, headers, route, choice, None).await
}

async fn change(
    admin: Admin,
    headers: HeaderMap,
    (scope, group): (String, String),
    choice: Selection,
    patch: Option<Value>,
) -> Response {
    let staff = match staff(&admin, &headers).await {
        Ok(staff) => staff,
        Err(status) => return rejected(status),
    };
    let provider = match backend(&admin) {
        Ok(provider) => provider,
        Err(status) => return rejected(status),
    };
    let setting = match provider.setting(&scope, &group, &choice) {
        Ok(setting) => setting,
        Err(error) => return rejected(status(error)),
    };
    let Some(revision) = expected(&headers) else {
        return rejected(StatusCode::PRECONDITION_REQUIRED);
    };
    let patch = match patch
        .as_ref()
        .map(|value| provider.validate(&setting, value))
        .transpose()
    {
        Ok(patch) => patch,
        Err(error) => return rejected(status(error)),
    };
    let current = match provider.read(&setting).await {
        Ok(current) => current,
        Err(error) => return rejected(status(error)),
    };
    if revision != current.revision {
        return rejected(StatusCode::PRECONDITION_FAILED);
    }
    if patch.is_none() && !current.can_reset {
        return rejected(StatusCode::BAD_REQUEST);
    }
    if patch.as_ref().is_some_and(|patch| {
        patch
            .iter()
            .all(|(key, value)| current.settings.get(key) == Some(value))
    }) || (patch.is_none() && current.inherited)
    {
        return document(current);
    }
    let Ok(request_id) = super::accounts::request_id() else {
        return rejected(StatusCode::SERVICE_UNAVAILABLE);
    };
    let setting_key = setting.key();
    let gate = if matches!(setting_key.as_str(), "factors" | "identity-providers") {
        "login"
    } else {
        &setting_key
    };
    let intent = match &patch {
        Some(patch) => json!({"setting":setting_key,"patch":patch}),
        None => json!({"setting":setting_key,"inherit":true}),
    };
    match admin
        .settings
        .begin_identity_change(
            &request_id,
            (provider.provider_key(), setting.scope(), gate),
            revision,
            &intent,
            &staff,
        )
        .await
    {
        Ok(true) => {}
        Ok(false) => return rejected(StatusCode::CONFLICT),
        Err(_) => return rejected(StatusCode::SERVICE_UNAVAILABLE),
    }

    let (outcome, result) = apply(provider, &setting, revision, patch.as_ref()).await;
    let new_revision = result
        .as_ref()
        .ok()
        .map(|snapshot| snapshot.revision.as_str());
    let saved = admin
        .settings
        .finish_identity_change(&request_id, outcome, new_revision)
        .await;
    tracing::info!(
        request_id,
        provider = provider.provider_key(),
        scope = setting.scope(),
        setting = setting_key,
        staff_issuer = staff.issuer,
        staff_subject = staff.subject,
        outcome,
        audit_completed = matches!(saved, Ok(true)),
        "identity settings change"
    );
    let mut response = if !matches!(saved, Ok(true)) {
        rejected(StatusCode::SERVICE_UNAVAILABLE)
    } else {
        match result {
            Ok(snapshot) => document(snapshot),
            Err(status) => rejected(status),
        }
    };
    if let Ok(value) = request_id.parse() {
        response.headers_mut().insert("x-request-id", value);
    }
    response
}

async fn apply(
    provider: &IdentityManagement,
    setting: &Setting<'_>,
    revision: &str,
    patch: Option<&serde_json::Map<String, Value>>,
) -> (&'static str, Result<SettingsSnapshot, StatusCode>) {
    let before = match provider.read(setting).await {
        Ok(before) => before,
        Err(error) => return ("rejected", Err(status(error))),
    };
    if before.revision != revision {
        return ("rejected", Err(StatusCode::PRECONDITION_FAILED));
    }
    let written = if let Some(patch) = patch {
        provider.write(setting, &before, patch).await
    } else {
        provider.reset(setting).await
    };
    if let Err(error) = &written
        && matches!(
            error,
            ManagementError::Invalid | ManagementError::Rejected | ManagementError::NotFound
        )
    {
        return (
            "rejected",
            Err(status(match error {
                ManagementError::Invalid => ManagementError::Invalid,
                ManagementError::NotFound => ManagementError::NotFound,
                _ => ManagementError::Rejected,
            })),
        );
    }
    // A provider can commit before the connection fails. Check it once more
    // without reissuing a write. Briefly allow the read projection to catch up.
    for delay in [0, 100, 300] {
        tokio::time::sleep(Duration::from_millis(delay)).await;
        if let Ok(after) = provider.read(setting).await {
            let agreed = match patch {
                Some(patch) => patch
                    .iter()
                    .all(|(key, value)| after.settings.get(key) == Some(value)),
                None => after.inherited,
            };
            if agreed {
                return ("applied", Ok(after));
            }
        }
    }
    ("unknown", Err(StatusCode::BAD_GATEWAY))
}
