use super::http::HttpResult;
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use serde::Deserialize;

use super::accounts::{Accounts, Cursor, request_id};
use crate::domain::{Error, Result};

pub(super) fn router() -> Router<Accounts> {
    Router::new()
        .route("/v1/account/organizations", get(list).post(create))
        .route(
            "/v1/account/organizations/{org}",
            get(read).patch(update).delete(archive),
        )
        .route(
            "/v1/account/organizations/{org}/workspaces",
            get(list_workspaces).post(create_workspace),
        )
        .route("/v1/account/organizations/{org}/members", get(members))
        .route(
            "/v1/account/organizations/{org}/members/{principal}",
            put(change_member).delete(remove_member),
        )
        .route(
            "/v1/account/organizations/{org}/invitations",
            get(invitations).post(invite),
        )
        .route(
            "/v1/account/organizations/{org}/invitations/{invitation}",
            delete(revoke_invite),
        )
        .route("/v1/account/organization-invitations/accept", post(accept))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    name: String,
    slug: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Update {
    name: Option<String>,
    slug: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct NewWorkspace {
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MemberRole {
    role: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Invitation {
    email: String,
    role: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Accept {
    token: String,
}

pub(super) fn id(value: &str, field: &'static str) -> Result<i64> {
    wire::id::parse(value).ok_or_else(|| Error::invalid(field))
}

pub(super) fn read_response(value: impl serde::Serialize) -> Response {
    ([("cache-control", "no-store")], Json(value)).into_response()
}

pub(super) fn write_response(
    status: StatusCode,
    request_id: String,
    payload: impl IntoResponse,
) -> Response {
    (
        status,
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", request_id),
        ],
        payload,
    )
        .into_response()
}

async fn list(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Query(cursor): Query<Cursor>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    Ok(read_response(
        store.organizations(&actor, cursor.after()?).await?,
    ))
}

async fn read(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(org): Path<String>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    Ok(read_response(
        store
            .organization(&actor, id(&org, "organization")?)
            .await?,
    ))
}

async fn create(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Json(body): Json<Create>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    let org = store
        .create_organization(&actor, &body.name, &body.slug, &correlation)
        .await?;
    Ok(write_response(StatusCode::CREATED, correlation, Json(org)))
}

async fn update(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(org): Path<String>,
    Json(body): Json<Update>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    let org = store
        .update_organization(
            &actor,
            id(&org, "organization")?,
            body.name.as_deref(),
            body.slug.as_deref(),
            &correlation,
        )
        .await?;
    Ok(write_response(StatusCode::OK, correlation, Json(org)))
}

async fn archive(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(org): Path<String>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    store
        .archive_organization(&actor, id(&org, "organization")?, &correlation)
        .await?;
    Ok(write_response(StatusCode::NO_CONTENT, correlation, ()))
}

async fn list_workspaces(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(org): Path<String>,
    Query(cursor): Query<Cursor>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    Ok(read_response(
        store
            .organization_workspaces(&actor, id(&org, "organization")?, cursor.after()?)
            .await?,
    ))
}

async fn create_workspace(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(org): Path<String>,
    Json(body): Json<NewWorkspace>,
) -> HttpResult<Response> {
    make_workspace(
        store,
        identity,
        headers,
        Some(id(&org, "organization")?),
        body,
    )
    .await
}

pub(super) async fn create_personal_workspace(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Json(body): Json<NewWorkspace>,
) -> HttpResult<Response> {
    make_workspace(store, identity, headers, None, body).await
}

async fn make_workspace(
    store: std::sync::Arc<dyn crate::storage::AccountStore>,
    identity: crate::identity::Identity,
    headers: HeaderMap,
    org: Option<i64>,
    body: NewWorkspace,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    let workspace = store
        .create_owned_workspace(&actor, org, &body.name, &correlation)
        .await?;
    Ok(write_response(
        StatusCode::CREATED,
        correlation,
        Json(workspace),
    ))
}

async fn members(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(org): Path<String>,
    Query(cursor): Query<Cursor>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    Ok(read_response(
        store
            .organization_members(&actor, id(&org, "organization")?, cursor.after()?)
            .await?,
    ))
}

async fn change_member(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((org, principal)): Path<(String, String)>,
    Json(body): Json<MemberRole>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    store
        .change_organization_member(
            &actor,
            id(&org, "organization")?,
            id(&principal, "principal")?,
            Some(&body.role),
            &correlation,
        )
        .await?;
    Ok(write_response(StatusCode::NO_CONTENT, correlation, ()))
}

async fn remove_member(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((org, principal)): Path<(String, String)>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    store
        .change_organization_member(
            &actor,
            id(&org, "organization")?,
            id(&principal, "principal")?,
            None,
            &correlation,
        )
        .await?;
    Ok(write_response(StatusCode::NO_CONTENT, correlation, ()))
}

async fn invitations(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(org): Path<String>,
    Query(cursor): Query<Cursor>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    Ok(read_response(
        store
            .organization_invitations(&actor, id(&org, "organization")?, cursor.after()?)
            .await?,
    ))
}

async fn invite(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(org): Path<String>,
    Json(body): Json<Invitation>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    let invitation = store
        .invite_organization_member(
            &actor,
            id(&org, "organization")?,
            &body.email,
            &body.role,
            &correlation,
        )
        .await?;
    Ok(write_response(
        StatusCode::CREATED,
        correlation,
        Json(invitation),
    ))
}

async fn revoke_invite(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((org, invitation)): Path<(String, String)>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    store
        .revoke_organization_invitation(
            &actor,
            id(&org, "organization")?,
            id(&invitation, "invitation")?,
            &correlation,
        )
        .await?;
    Ok(write_response(StatusCode::NO_CONTENT, correlation, ()))
}

async fn accept(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Json(body): Json<Accept>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    let org = store
        .accept_organization_invitation(&actor, &body.token, &correlation)
        .await?;
    Ok(write_response(StatusCode::OK, correlation, Json(org)))
}
