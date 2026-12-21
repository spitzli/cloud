use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use provider::identity::Error;
use serde_json::{Value, json};
use wire::identity::SettingKey;

use super::installation_config::{Admin, authorize, reply};
use crate::{
    identity::IdentityBinding,
    identity_management::{IdentityManagement, Selection, SettingsSnapshot, valid_revision},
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
) -> Result<(IdentityBinding<'a>, IdentityManagement), StatusCode> {
    let staff = authorize(admin, headers)
        .await?
        .ok_or(StatusCode::FORBIDDEN)?;
    let binding = backend(admin)?;
    if !super::operator_iam::managed(admin) && !binding.permits(staff.subject()) {
        return Err(StatusCode::FORBIDDEN);
    }
    if let Some(adapter) = &binding.delegated {
        let auth = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .ok_or(StatusCode::UNAUTHORIZED)?;
        let scoped = adapter(staff.issuer(), auth).map_err(|_| StatusCode::FORBIDDEN)?;
        return Ok((staff, scoped));
    }
    Ok((staff, binding.clone()))
}

fn backend(admin: &Admin) -> Result<&IdentityManagement, StatusCode> {
    admin
        .identity_management
        .as_ref()
        .ok_or(StatusCode::NOT_FOUND)
}

fn status(error: Error) -> StatusCode {
    match error {
        Error::Invalid => StatusCode::BAD_REQUEST,
        Error::NotFound | Error::Unsupported => StatusCode::NOT_FOUND,
        Error::Forbidden => StatusCode::FORBIDDEN,
        Error::Stale => StatusCode::PRECONDITION_FAILED,
        Error::Conflict => StatusCode::CONFLICT,
        Error::Rejected => StatusCode::UNPROCESSABLE_ENTITY,
        _ => StatusCode::BAD_GATEWAY,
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
        .filter(|value| valid_revision(value))
}

fn setting(scope: String, group: String, choice: Selection) -> SettingKey {
    SettingKey {
        scope,
        group,
        locale: choice.locale.unwrap_or_default(),
        variant: choice.variant.unwrap_or_default(),
    }
}

async fn catalog(State(admin): State<Admin>, headers: HeaderMap) -> Response {
    match staff(&admin, &headers).await {
        Ok((_, provider)) => match provider.catalog().await {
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
    let (_, provider) = match staff(&admin, &headers).await {
        Ok(pair) => pair,
        Err(status) => return rejected(status),
    };
    let setting = setting(scope, group, choice);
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
    let (staff, provider) = match staff(&admin, &headers).await {
        Ok(pair) => pair,
        Err(status) => return rejected(status),
    };
    let setting = setting(scope, group, choice);
    let Some(revision) = expected(&headers) else {
        return rejected(StatusCode::PRECONDITION_REQUIRED);
    };
    let patch = match patch {
        Some(Value::Object(patch)) if !patch.is_empty() => Some(patch),
        None => None,
        _ => return rejected(StatusCode::BAD_REQUEST),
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
    let setting_key = [&setting.group, &setting.variant, &setting.locale]
        .into_iter()
        .filter(|part| !part.is_empty())
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join("/");
    let gate = if matches!(setting_key.as_str(), "factors" | "identity-providers") {
        "login"
    } else {
        &setting_key
    };
    let intent = match &patch {
        Some(patch) => json!({"setting":setting_key,"fields":patch.keys().collect::<Vec<_>>()}),
        None => json!({"setting":setting_key,"inherit":true}),
    };
    match admin
        .settings
        .begin_identity_change(
            &request_id,
            (provider.provider_key(), &setting.scope, gate),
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

    let result = provider
        .change(setting.clone(), &request_id, revision, patch.as_ref())
        .await;
    let outcome = match &result {
        Ok(_) => "applied",
        Err(Error::Uncertain | Error::Unavailable) => "unknown",
        Err(_) => "rejected",
    };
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
        scope = &setting.scope,
        setting = setting_key,
        staff_issuer = staff.issuer(),
        staff = super::identity_organizations::masked(staff.subject()),
        outcome,
        audit_completed = matches!(saved, Ok(true)),
        "identity settings change"
    );
    let mut response = if !matches!(saved, Ok(true)) {
        rejected(StatusCode::SERVICE_UNAVAILABLE)
    } else {
        match result {
            Ok(snapshot) => document(snapshot),
            Err(error) => rejected(status(error)),
        }
    };
    if let Ok(value) = request_id.parse() {
        response.headers_mut().insert("x-request-id", value);
    }
    response
}
