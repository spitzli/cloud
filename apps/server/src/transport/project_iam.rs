use super::http::HttpResult;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, put},
};
use serde::Deserialize;

use super::accounts::{Accounts, request_id};
use crate::{
    domain::{Error, Result},
    storage::project_iam::ProjectRole,
};

pub(super) fn router() -> Router<Accounts> {
    Router::new()
        .route("/v1/account/projects/{project}/members", get(list))
        .route(
            "/v1/account/projects/{project}/members/{principal}",
            put(assign).delete(revoke),
        )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    after: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Assignment {
    role: ProjectRole,
}

fn id(value: &str, field: &'static str) -> Result<i64> {
    wire::id::parse(value).ok_or_else(|| Error::invalid(field))
}

async fn list(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(project): Path<String>,
    Query(cursor): Query<Cursor>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let after = cursor
        .after
        .as_deref()
        .map_or(Ok(0), |value| id(value, "after"))?;
    let page = store
        .list_project_iam_members(&account, id(&project, "project")?, after)
        .await?;
    Ok(([("cache-control", "no-store")], Json(page)))
}

async fn assign(
    State(accounts): State<Accounts>,
    headers: HeaderMap,
    Path((project, principal)): Path<(String, String)>,
    Json(input): Json<Assignment>,
) -> HttpResult<impl IntoResponse> {
    change(accounts, headers, project, principal, Some(input.role)).await
}

async fn revoke(
    State(accounts): State<Accounts>,
    headers: HeaderMap,
    Path((project, principal)): Path<(String, String)>,
) -> HttpResult<impl IntoResponse> {
    change(accounts, headers, project, principal, None).await
}

async fn change(
    (store, identity): Accounts,
    headers: HeaderMap,
    project: String,
    principal: String,
    role: Option<ProjectRole>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let request_id = request_id()?;
    store
        .change_project_iam_member(
            &account,
            id(&project, "project")?,
            id(&principal, "principal")?,
            role,
            &request_id,
        )
        .await?;
    Ok((
        StatusCode::NO_CONTENT,
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", request_id),
        ],
    ))
}
