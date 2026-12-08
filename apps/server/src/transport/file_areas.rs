use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{Path, Query, State, rejection::QueryRejection},
    http::HeaderMap,
    response::IntoResponse,
    routing::get,
};
use serde::Deserialize;

use super::accounts::{Accounts, request_id, workspace_id};
use crate::{
    domain::{Error, Result},
    identity::Identity,
    storage::postgres::PostgresStore,
};

pub fn router(store: Arc<PostgresStore>, identity: Identity) -> Router {
    Router::new()
        .route("/v1/account/workspaces/{workspace}/file-areas", get(list))
        .route(
            "/v1/account/workspaces/{workspace}/file-areas/{area}",
            get(detail),
        )
        .with_state((store, identity))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    after: Option<String>,
}

async fn list(
    State((store, identity)): State<Accounts>,
    Path(workspace): Path<String>,
    headers: HeaderMap,
    query: std::result::Result<Query<Cursor>, QueryRejection>,
) -> Result<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let Query(query) = query.map_err(|_| Error::invalid("query"))?;
    let after = query.after.as_deref().map_or(Ok(0), |value| {
        wire::id::parse(value).ok_or_else(|| Error::invalid("after"))
    })?;
    let request = request_id()?;
    let page = store
        .list_file_areas(&account, workspace_id(&workspace)?, after, &request)
        .await?;
    Ok((
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", request),
        ],
        Json(page),
    ))
}

async fn detail(
    State((store, identity)): State<Accounts>,
    Path((workspace, area)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let area = wire::id::parse(&area).ok_or_else(|| Error::invalid("area"))?;
    let request = request_id()?;
    let area = store
        .get_file_area(&account, workspace_id(&workspace)?, area, &request)
        .await?;
    Ok((
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", request),
        ],
        Json(area),
    ))
}
