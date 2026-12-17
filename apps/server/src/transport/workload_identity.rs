use super::http::HttpResult;
use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{delete, get, post, put},
};
use serde::Deserialize;
use wire::cloud::{FailureCode, ProjectId};

use super::{
    accounts::{Accounts, request_id, workspace_id},
    workload_exchange::Availability,
};
use crate::{
    domain::{Error, Project},
    storage::workload_identity::{BindingInput, CreateWorkloadIdentity, ResourceKind},
};

pub(super) fn router() -> Router<Accounts> {
    Router::new()
        .route(
            "/v1/account/workspaces/{workspace}/workload-identity",
            get(list),
        )
        .route(
            "/v1/account/workspaces/{workspace}/workload-identity/service-accounts",
            post(create_service_account),
        )
        .route(
            "/v1/account/workspaces/{workspace}/workload-identity/providers",
            post(create_provider),
        )
        .route(
            "/v1/account/workspaces/{workspace}/workload-identity/bindings",
            post(create_binding),
        )
        .route(
            "/v1/account/workspaces/{workspace}/workload-identity/bindings/{id}/project",
            put(grant_project).delete(revoke_project),
        )
        .route(
            "/v1/account/workspaces/{workspace}/workload-identity/{kind}/{resource}",
            delete(disable),
        )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Name {
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Binding {
    service_account: String,
    provider: String,
    repository_owner_id: String,
    repository_id: String,
    subject: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    project: String,
}

async fn list(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(workspace): Path<String>,
    enabled: Option<Extension<Availability>>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let catalog = store
        .list_workload_identity(
            &account,
            workspace_id(&workspace)?,
            enabled.is_some_and(|flag| flag.0.0),
        )
        .await?;
    Ok(([("cache-control", "no-store")], Json(catalog)))
}

async fn create_service_account(
    State(state): State<Accounts>,
    headers: HeaderMap,
    Path(workspace): Path<String>,
    Json(input): Json<Name>,
) -> HttpResult<impl IntoResponse> {
    create(
        state,
        headers,
        workspace,
        CreateWorkloadIdentity::service_account(input.name)?,
    )
    .await
}

async fn create_provider(
    State(state): State<Accounts>,
    headers: HeaderMap,
    Path(workspace): Path<String>,
    Json(input): Json<Name>,
) -> HttpResult<impl IntoResponse> {
    create(
        state,
        headers,
        workspace,
        CreateWorkloadIdentity::provider(input.name)?,
    )
    .await
}

async fn create_binding(
    State(state): State<Accounts>,
    headers: HeaderMap,
    Path(workspace): Path<String>,
    Json(input): Json<Binding>,
) -> HttpResult<impl IntoResponse> {
    create(
        state,
        headers,
        workspace,
        CreateWorkloadIdentity::Binding(BindingInput::parse(
            &input.service_account,
            &input.provider,
            input.repository_owner_id,
            input.repository_id,
            input.subject,
        )?),
    )
    .await
}

async fn create(
    (store, identity): Accounts,
    headers: HeaderMap,
    workspace: String,
    input: CreateWorkloadIdentity,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let request = request_id()?;
    let created = store
        .create_workload_identity(&account, workspace_id(&workspace)?, input, &request)
        .await?;
    Ok((
        StatusCode::CREATED,
        response_headers(request),
        Json(created),
    ))
}

async fn disable(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((workspace, kind, id)): Path<(String, String, String)>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let kind = match kind.as_str() {
        "service-accounts" => ResourceKind::ServiceAccount,
        "providers" => ResourceKind::Provider,
        "bindings" => ResourceKind::Binding,
        _ => return Err(FailureCode::NotFound.into()),
    };
    let id = wire::id::parse(&id).ok_or_else(|| Error::invalid("id"))?;
    let request = request_id()?;
    store
        .disable_workload_identity(&account, workspace_id(&workspace)?, id, kind, &request)
        .await?;
    Ok((StatusCode::NO_CONTENT, response_headers(request)))
}

async fn grant_project(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((workspace, id)): Path<(String, String)>,
    Json(input): Json<Grant>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let binding = wire::id::parse(&id).ok_or_else(|| Error::invalid("binding"))?;
    let project = Project::parse(Some(ProjectId {
        value: input.project,
    }))?;
    let request = request_id()?;
    let grant = store
        .grant_workload_project(
            &account,
            workspace_id(&workspace)?,
            binding,
            project,
            &request,
        )
        .await?;
    Ok((response_headers(request), Json(grant)))
}

async fn revoke_project(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((workspace, id)): Path<(String, String)>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let binding = wire::id::parse(&id).ok_or_else(|| Error::invalid("binding"))?;
    let request = request_id()?;
    store
        .revoke_workload_project(&account, workspace_id(&workspace)?, binding, &request)
        .await?;
    Ok((StatusCode::NO_CONTENT, response_headers(request)))
}

fn response_headers(request: String) -> [(&'static str, String); 2] {
    [
        ("cache-control", "no-store".to_owned()),
        ("x-request-id", request),
    ]
}
