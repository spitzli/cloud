use super::http::HttpResult;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, put},
};
use serde::Deserialize;
use serde_json::json;

use super::accounts::{Accounts, request_id, workspace_id};
use crate::{
    domain::{Error, Result},
    storage::workspace_roles::{RoleAssignment, RoleDefinition},
};

pub(super) fn router() -> Router<Accounts> {
    Router::new()
        .route(
            "/v1/account/workspaces/{workspace}/roles",
            get(list).post(create),
        )
        .route(
            "/v1/account/workspaces/{workspace}/roles/{role}",
            put(update).delete(disable),
        )
        .route(
            "/v1/account/workspaces/{workspace}/members/{principal}/role",
            put(assign),
        )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    after: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Definition {
    name: String,
    permissions: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Update {
    name: String,
    permissions: Vec<String>,
    expected_revision: i32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Revision {
    expected_revision: i32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Assignment {
    role: String,
    role_revision: Option<i32>,
}

fn id(value: &str, field: &'static str) -> Result<i64> {
    wire::id::parse(value).ok_or_else(|| Error::invalid(field))
}

fn mutation_headers(request: String) -> [(&'static str, String); 2] {
    [
        ("cache-control", "no-store".to_owned()),
        ("x-request-id", request),
    ]
}

async fn list(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(workspace): Path<String>,
    Query(cursor): Query<Cursor>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let after = cursor
        .after
        .as_deref()
        .map_or(Ok(0), |value| id(value, "after"))?;
    let catalog = store
        .list_workspace_roles(&account, workspace_id(&workspace)?, after)
        .await?;
    Ok(([("cache-control", "no-store")], Json(catalog)))
}

async fn create(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(workspace): Path<String>,
    Json(input): Json<Definition>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let request = request_id()?;
    let role = store
        .create_workspace_role(
            &account,
            workspace_id(&workspace)?,
            RoleDefinition::parse(input.name, input.permissions)?,
            &request,
        )
        .await?;
    Ok((StatusCode::CREATED, mutation_headers(request), Json(role)))
}

async fn update(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((workspace, role)): Path<(String, String)>,
    Json(input): Json<Update>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let request = request_id()?;
    let revision = store
        .change_workspace_role(
            &account,
            workspace_id(&workspace)?,
            id(&role, "role")?,
            input.expected_revision,
            Some(RoleDefinition::parse(input.name, input.permissions)?),
            &request,
        )
        .await?;
    Ok((
        mutation_headers(request),
        Json(json!({ "revision":revision })),
    ))
}

async fn disable(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((workspace, role)): Path<(String, String)>,
    Query(query): Query<Revision>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let request = request_id()?;
    store
        .change_workspace_role(
            &account,
            workspace_id(&workspace)?,
            id(&role, "role")?,
            query.expected_revision,
            None,
            &request,
        )
        .await?;
    Ok((StatusCode::NO_CONTENT, mutation_headers(request)))
}

async fn assign(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((workspace, principal)): Path<(String, String)>,
    Json(input): Json<Assignment>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let request = request_id()?;
    store
        .change_workspace_member_role(
            &account,
            workspace_id(&workspace)?,
            id(&principal, "principal")?,
            RoleAssignment::parse(&input.role, input.role_revision)?,
            &request,
        )
        .await?;
    Ok((StatusCode::NO_CONTENT, mutation_headers(request)))
}
