use super::http::HttpResult;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use serde::Deserialize;

use super::accounts::{Accounts, Cursor, request_id};
use crate::{
    domain::{Error, Result},
    storage::transfers::{TransferDestination, TransferSource},
};

pub(super) fn router() -> Router<Accounts> {
    Router::new()
        .route("/v1/account/transfers", get(list))
        .route("/v1/account/transfers/{transfer}", delete(cancel))
        .route("/v1/account/transfers/{transfer}/accept", post(accept))
        .route(
            "/v1/account/workspaces/{workspace}/transfers",
            post(propose_workspace),
        )
        .route(
            "/v1/account/projects/{project}/transfers",
            post(propose_project),
        )
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum OwnerKind {
    Account,
    Organization,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct WorkspaceProposal {
    destination_kind: OwnerKind,
    destination_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProjectProposal {
    destination_workspace: String,
}

fn id(value: &str, field: &'static str) -> Result<i64> {
    wire::id::parse(value).ok_or_else(|| Error::invalid(field))
}

async fn list(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Query(cursor): Query<Cursor>,
) -> HttpResult<impl IntoResponse> {
    let actor = identity.account(&headers).await?;
    let transfers = store.list_transfers(&actor, cursor.after()?).await?;
    Ok(([("cache-control", "no-store")], Json(transfers)))
}

async fn propose_workspace(
    State(accounts): State<Accounts>,
    headers: HeaderMap,
    Path(workspace): Path<String>,
    Json(input): Json<WorkspaceProposal>,
) -> HttpResult<Response> {
    let destination_id = id(&input.destination_id, "destinationId")?;
    let destination = match input.destination_kind {
        OwnerKind::Account => TransferDestination::Account(destination_id),
        OwnerKind::Organization => TransferDestination::Organization(destination_id),
    };
    propose(
        accounts,
        headers,
        TransferSource::Workspace(id(&workspace, "workspace")?),
        destination,
    )
    .await
}

async fn propose_project(
    State(accounts): State<Accounts>,
    headers: HeaderMap,
    Path(project): Path<String>,
    Json(input): Json<ProjectProposal>,
) -> HttpResult<Response> {
    propose(
        accounts,
        headers,
        TransferSource::Project(id(&project, "project")?),
        TransferDestination::Workspace(id(&input.destination_workspace, "destinationWorkspace")?),
    )
    .await
}

async fn propose(
    (store, identity): Accounts,
    headers: HeaderMap,
    source: TransferSource,
    destination: TransferDestination,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    let transfer = store
        .propose_transfer(&actor, source, destination, &correlation)
        .await?;
    Ok((
        StatusCode::CREATED,
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", correlation),
        ],
        Json(transfer),
    )
        .into_response())
}

async fn accept(
    State(accounts): State<Accounts>,
    headers: HeaderMap,
    Path(transfer): Path<String>,
) -> HttpResult<Response> {
    finish(accounts, headers, &transfer, true).await
}

async fn cancel(
    State(accounts): State<Accounts>,
    headers: HeaderMap,
    Path(transfer): Path<String>,
) -> HttpResult<Response> {
    finish(accounts, headers, &transfer, false).await
}

async fn finish(
    (store, identity): Accounts,
    headers: HeaderMap,
    transfer: &str,
    accept: bool,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    store
        .finish_transfer(&actor, id(transfer, "transfer")?, accept, &correlation)
        .await?;
    Ok((
        StatusCode::NO_CONTENT,
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", correlation),
        ],
    )
        .into_response())
}
