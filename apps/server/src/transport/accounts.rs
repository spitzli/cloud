use super::http::HttpResult;
use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use serde::Deserialize;
use wire::cloud::FailureCode;

use crate::{
    domain::{Error, Result},
    identity::{AccountActor, Identity},
    storage::{AccountStore, workspace_roles::RoleAssignment},
};

pub(super) type Accounts = (Arc<dyn AccountStore>, Identity);

pub fn router(store: Arc<dyn AccountStore>, identity: Identity, organization_only: bool) -> Router {
    let router = if organization_only {
        Router::new().route("/v1/account/workspaces", get(list))
    } else {
        Router::new()
            .route("/v1/account/personal-workspace", post(ensure))
            .route("/v1/account/register", post(register))
            .route(
                "/v1/account/workspaces",
                get(list).post(super::organizations::create_personal_workspace),
            )
    };
    router
        .route("/v1/account/workspaces/{workspace}", get(workspace))
        .route(
            "/v1/account/workspaces/{workspace}/projects",
            get(projects).post(create_project),
        )
        .route(
            "/v1/account/workspaces/{workspace}/invitations",
            post(invite),
        )
        .route(
            "/v1/account/workspace-invitations/accept",
            post(accept_invitation),
        )
        .route("/v1/account/workspaces/{workspace}/members", get(members))
        .route(
            "/v1/account/workspaces/{workspace}/members/{principal}",
            delete(revoke_member),
        )
        .merge(super::organizations::router())
        .merge(super::workspace_roles::router())
        .merge(super::project_iam::router())
        .merge(super::iam_policies::router())
        .merge(super::transfers::router())
        .merge(super::workload_identity::router())
        .layer(DefaultBodyLimit::max(4096))
        .with_state((store, identity))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Cursor {
    after: Option<String>,
    #[serde(rename = "pageSize")]
    page_size: Option<u32>,
}

impl Cursor {
    pub(super) fn page(&self) -> Result<spitzli_storage::pagination::PageRequest> {
        let after = self.after.as_deref().map_or(Ok(0), |value| {
            wire::id::parse(value).ok_or_else(|| Error::invalid("after"))
        })?;
        spitzli_storage::pagination::PageRequest::new(after, self.page_size)
    }
}

async fn ensure(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
) -> HttpResult<Response> {
    let account = identity.account(&headers).await?;
    ensure_workspace(store.as_ref(), &account).await
}

async fn register(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
) -> HttpResult<Response> {
    let account = identity.registration_account(&headers).await?;
    ensure_workspace(store.as_ref(), &account).await
}

async fn ensure_workspace(
    store: &dyn AccountStore,
    account: &AccountActor,
) -> HttpResult<Response> {
    let request_id = request_id()?;
    let workspace = store
        .ensure_personal_workspace(account, &request_id)
        .await?;
    Ok((
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", request_id),
        ],
        Json(workspace),
    )
        .into_response())
}

pub(super) fn request_id() -> Result<String> {
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|_| FailureCode::Unavailable)?;
    Ok(hex::encode(random))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Invite {
    email: String,
    role: String,
    role_revision: Option<i32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Redeem {
    token: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewProject {
    name: String,
}

async fn create_project(
    State((store, identity)): State<Accounts>,
    Path(workspace): Path<String>,
    headers: HeaderMap,
    Json(project): Json<NewProject>,
) -> HttpResult<Response> {
    let account = identity.account(&headers).await?;
    let correlation = request_id()?;
    let project = store
        .create_workspace_project(
            &account,
            workspace_id(&workspace)?,
            &project.name,
            &correlation,
        )
        .await?;
    Ok((
        StatusCode::CREATED,
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", correlation),
        ],
        Json(project),
    )
        .into_response())
}

pub(super) fn workspace_id(value: &str) -> Result<i64> {
    wire::id::parse(value).ok_or_else(|| Error::invalid("workspace"))
}

async fn workspace(
    State((store, identity)): State<Accounts>,
    Path(workspace): Path<String>,
    headers: HeaderMap,
) -> HttpResult<Response> {
    let account = identity.account(&headers).await?;
    let workspace = store
        .account_workspace(&account, workspace_id(&workspace)?)
        .await?;
    Ok(([("cache-control", "no-store")], Json(workspace)).into_response())
}

async fn invite(
    State((store, identity)): State<Accounts>,
    Path(workspace): Path<String>,
    headers: HeaderMap,
    Json(invite): Json<Invite>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let request = request_id()?;
    let invitation = store
        .invite_workspace_member(
            &account,
            workspace_id(&workspace)?,
            &invite.email,
            RoleAssignment::parse(&invite.role, invite.role_revision)?,
            &request,
        )
        .await?;
    Ok((
        StatusCode::CREATED,
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", request),
        ],
        Json(invitation),
    ))
}

async fn accept_invitation(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Json(redeem): Json<Redeem>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let request = request_id()?;
    let joined = store
        .accept_workspace_invitation(&account, &redeem.token, &request)
        .await?;
    Ok((
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", request),
        ],
        Json(joined),
    ))
}

async fn members(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(workspace): Path<String>,
    query: std::result::Result<Query<Cursor>, axum::extract::rejection::QueryRejection>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let Query(query) = query.map_err(|_| Error::invalid("query"))?;
    let page = store
        .list_workspace_members(&account, workspace_id(&workspace)?, query.page()?)
        .await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(page)))
}

async fn revoke_member(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((workspace, principal)): Path<(String, String)>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let request = request_id()?;
    let principal = wire::id::parse(&principal).ok_or_else(|| Error::invalid("principal"))?;
    store
        .revoke_workspace_member(&account, workspace_id(&workspace)?, principal, &request)
        .await?;
    Ok((
        StatusCode::NO_CONTENT,
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", request),
        ],
    ))
}

async fn list(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    query: std::result::Result<Query<Cursor>, axum::extract::rejection::QueryRejection>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let Query(query) = query.map_err(|_| Error::invalid("query"))?;
    let page = store
        .list_account_workspaces(&account, query.page()?)
        .await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(page)))
}

async fn projects(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(workspace): Path<String>,
    query: std::result::Result<Query<Cursor>, axum::extract::rejection::QueryRejection>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let workspace = wire::id::parse(&workspace).ok_or_else(|| Error::invalid("workspace"))?;
    let Query(query) = query.map_err(|_| Error::invalid("query"))?;
    let page = store
        .list_workspace_projects(&account, workspace, query.page()?)
        .await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(page)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pagination_rejects_bad_cursors_and_sizes() {
        for query in [
            "after=0",
            "after=01",
            "after=",
            "pageSize=0",
            "pageSize=51",
            "pageSize=-1",
            "pageSize=1&pageSize=2",
            "offset=1",
        ] {
            let uri = format!("/?{query}").parse().unwrap();
            if let Ok(Query(cursor)) = Query::<Cursor>::try_from_uri(&uri) {
                assert!(cursor.page().is_err(), "{query}");
            }
        }
    }
}
