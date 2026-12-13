use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::json;
use wire::cloud::FailureCode;

use super::{
    accounts::{Accounts, Cursor, request_id, workspace_id},
    http::{HttpError, HttpResult},
};
use crate::{
    domain::Error,
    storage::iam_policies::{Binding, Policy, PolicyEffect, PolicyScope, PolicyTarget},
};

pub(super) fn router() -> Router<Accounts> {
    Router::new()
        .route(
            "/v1/account/projects/{project}/explain-iam-access",
            post(explain),
        )
        .route(
            "/v1/account/{scope}/{resource}/iam-roles",
            get(custom_roles).post(create_custom_role),
        )
        .route(
            "/v1/account/{scope}/{resource}/iam-roles/{role}",
            axum::routing::put(update_custom_role),
        )
        .route(
            "/v1/account/projects/{project}/iam-tags",
            get(get_tags).put(set_tags),
        )
        .route(
            "/v1/account/organizations/{org}/iam-groups",
            get(groups).post(create_group),
        )
        .route(
            "/v1/account/organizations/{org}/iam-groups/{group}",
            axum::routing::put(set_group_members),
        )
        .route("/v1/account/iam-projects", get(list_projects))
        .route(
            "/v1/account/{scope}/{resource}/iam-inherited-policies",
            get(inherited),
        )
        .route(
            "/v1/account/{scope}/{resource}/iam-policy",
            get(get_allow).put(set_allow),
        )
        .route(
            "/v1/account/{scope}/{resource}/iam-deny-policy",
            get(get_deny).put(set_deny),
        )
        .route("/v1/account/{scope}/{resource}/iam-options", get(options))
        .route(
            "/v1/account/projects/{project}/test-iam-permissions",
            post(test),
        )
        .layer(DefaultBodyLimit::max(16 * 1024))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Replacement {
    etag: String,
    bindings: Vec<Binding>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TestPermissions {
    permissions: Vec<String>,
}

fn target(scope: &str, resource: &str, effect: PolicyEffect) -> HttpResult<PolicyTarget> {
    Ok(PolicyTarget {
        scope: PolicyScope::from_path(scope).ok_or(FailureCode::NotFound)?,
        resource: workspace_id(resource)?,
        effect,
    })
}

fn reply(policy: Policy) -> Response {
    (
        [
            ("cache-control", "no-store".to_owned()),
            ("etag", format!("\"{}\"", policy.etag)),
        ],
        Json(policy),
    )
        .into_response()
}

async fn get_allow(
    State(state): State<Accounts>,
    headers: HeaderMap,
    Path((scope, id)): Path<(String, String)>,
) -> HttpResult<Response> {
    get_policy(state, headers, target(&scope, &id, PolicyEffect::Allow)?).await
}

async fn get_deny(
    State(state): State<Accounts>,
    headers: HeaderMap,
    Path((scope, id)): Path<(String, String)>,
) -> HttpResult<Response> {
    get_policy(state, headers, target(&scope, &id, PolicyEffect::Deny)?).await
}

async fn get_policy(
    (store, identity): Accounts,
    headers: HeaderMap,
    target: PolicyTarget,
) -> HttpResult<Response> {
    let account = identity.account(&headers).await?;
    Ok(reply(store.get_iam_policy(&account, target).await?))
}

async fn set_allow(
    State(state): State<Accounts>,
    headers: HeaderMap,
    Path((scope, id)): Path<(String, String)>,
    Json(body): Json<Replacement>,
) -> HttpResult<Response> {
    set_policy(
        state,
        headers,
        target(&scope, &id, PolicyEffect::Allow)?,
        body,
    )
    .await
}

async fn set_deny(
    State(state): State<Accounts>,
    headers: HeaderMap,
    Path((scope, id)): Path<(String, String)>,
    Json(body): Json<Replacement>,
) -> HttpResult<Response> {
    set_policy(
        state,
        headers,
        target(&scope, &id, PolicyEffect::Deny)?,
        body,
    )
    .await
}

async fn set_policy(
    (store, identity): Accounts,
    headers: HeaderMap,
    target: PolicyTarget,
    body: Replacement,
) -> HttpResult<Response> {
    let account = identity.account(&headers).await?;
    let request_id = request_id()?;
    let expected = target
        .revision(&body.etag)
        .ok_or_else(|| Error::invalid("etag"))?;
    let mut response = match store.set_iam_policy(&account,target,expected,body.bindings,&request_id).await {
        Ok(policy) => reply(policy),
        Err(error) if error.code == FailureCode::StaleGeneration => {
            (
                StatusCode::CONFLICT,
                [("cache-control", "no-store"), ("content-type", "application/problem+json")],
                Json(json!({"type":"about:blank","title":"IAM policy revision conflict","status":409,"failure":error.wire()})),
            ).into_response()
        }
        Err(error) => return Err(HttpError(error)),
    };
    response.headers_mut().insert(
        "x-request-id",
        request_id.parse().map_err(|_| FailureCode::Unavailable)?,
    );
    Ok(response)
}

async fn test(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(project): Path<String>,
    Json(body): Json<TestPermissions>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let permissions = store
        .test_iam_permissions(&account, workspace_id(&project)?, body.permissions)
        .await?;
    Ok((
        [("cache-control", "no-store")],
        Json(json!({"permissions":permissions})),
    ))
}

async fn options(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((scope, id)): Path<(String, String)>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let target = target(&scope, &id, PolicyEffect::Allow)?;
    Ok((
        [("cache-control", "no-store")],
        Json(store.policy_options(&account, target).await?),
    ))
}

async fn list_projects(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Query(cursor): Query<Cursor>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let page = store.list_iam_projects(&account, cursor.after()?).await?;
    Ok(([("cache-control", "no-store")], Json(page)))
}

async fn inherited(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((scope, id)): Path<(String, String)>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let target = target(&scope, &id, PolicyEffect::Allow)?;
    Ok((
        [("cache-control", "no-store")],
        Json(store.inherited_iam_policies(&account, target).await?),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewGroup {
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GroupReplacement {
    etag: String,
    members: Vec<String>,
}

async fn groups(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(org): Path<String>,
    Query(cursor): Query<Cursor>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let list = store
        .list_iam_groups(&account, workspace_id(&org)?, cursor.after()?)
        .await?;
    Ok(([("cache-control", "no-store")], Json(list)))
}

async fn create_group(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(org): Path<String>,
    Json(body): Json<NewGroup>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let request_id = request_id()?;
    let group = store
        .create_iam_group(&account, workspace_id(&org)?, body.name, &request_id)
        .await?;
    Ok((
        StatusCode::CREATED,
        [
            ("cache-control", "no-store".to_owned()),
            ("x-request-id", request_id),
        ],
        Json(group),
    ))
}

async fn set_group_members(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((org, group)): Path<(String, String)>,
    Json(body): Json<GroupReplacement>,
) -> HttpResult<Response> {
    use crate::storage::iam_policies::group_etag;
    let account = identity.account(&headers).await?;
    let org = workspace_id(&org)?;
    let group = workspace_id(&group)?;
    let revision = body
        .etag
        .rsplit('-')
        .next()
        .and_then(|raw| raw.parse::<i64>().ok())
        .filter(|rev| *rev > 0 && group_etag(org, group, *rev) == body.etag)
        .ok_or_else(|| Error::invalid("etag"))?;
    let request_id = request_id()?;
    match store.set_iam_group_members(&account,org,group,revision,body.members,&request_id).await {
        Ok(group) => Ok(([("cache-control","no-store".to_owned()),("x-request-id",request_id)],Json(group)).into_response()),
        Err(error) if error.code==FailureCode::StaleGeneration => Ok((
            StatusCode::CONFLICT,
            [("cache-control","no-store".to_owned()),("content-type","application/problem+json".to_owned()),("x-request-id",request_id)],
            Json(json!({"type":"about:blank","title":"IAM group revision conflict","status":409,"failure":error.wire()})),
        ).into_response()),
        Err(error) => Err(HttpError(error)),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplaceTags {
    etag: String,
    tags: std::collections::BTreeMap<String, String>,
}

async fn get_tags(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(project): Path<String>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let tags = store
        .get_project_tags(&account, workspace_id(&project)?)
        .await?;
    Ok(([("cache-control", "no-store")], Json(tags)))
}

async fn set_tags(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(project): Path<String>,
    Json(body): Json<ReplaceTags>,
) -> HttpResult<Response> {
    let account = identity.account(&headers).await?;
    let project = workspace_id(&project)?;
    let revision = body
        .etag
        .rsplit('-')
        .next()
        .and_then(|raw| raw.parse::<i64>().ok())
        .filter(|rev| *rev >= 0 && format!("tags-{project}-{rev}") == body.etag)
        .ok_or_else(|| Error::invalid("etag"))?;
    let request_id = request_id()?;
    match store.set_project_tags(&account,project,revision,body.tags,&request_id).await {
        Ok(tags) => Ok(([("cache-control","no-store".to_owned()),("x-request-id",request_id)],Json(tags)).into_response()),
        Err(error) if error.code==FailureCode::StaleGeneration => Ok((
            StatusCode::CONFLICT,
            [("cache-control","no-store".to_owned()),("content-type","application/problem+json".to_owned()),("x-request-id",request_id)],
            Json(json!({"type":"about:blank","title":"IAM tag revision conflict","status":409,"failure":error.wire()})),
        ).into_response()),
        Err(error) => Err(HttpError(error)),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CustomRoleInput {
    title: String,
    permissions: Vec<String>,
    revision: Option<i64>,
    #[serde(default)]
    disabled: bool,
}

async fn custom_roles(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path((scope, resource)): Path<(String, String)>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let target = target(&scope, &resource, PolicyEffect::Allow)?;
    Ok((
        [("cache-control", "no-store")],
        Json(store.list_custom_roles(&account, target).await?),
    ))
}

async fn create_custom_role(
    State(state): State<Accounts>,
    headers: HeaderMap,
    Path((scope, resource)): Path<(String, String)>,
    Json(input): Json<CustomRoleInput>,
) -> HttpResult<Response> {
    change_custom_role(
        state,
        headers,
        target(&scope, &resource, PolicyEffect::Allow)?,
        None,
        input,
    )
    .await
}

async fn update_custom_role(
    State(state): State<Accounts>,
    headers: HeaderMap,
    Path((scope, resource, role)): Path<(String, String, String)>,
    Json(input): Json<CustomRoleInput>,
) -> HttpResult<Response> {
    change_custom_role(
        state,
        headers,
        target(&scope, &resource, PolicyEffect::Allow)?,
        Some(role),
        input,
    )
    .await
}

async fn change_custom_role(
    (store, identity): Accounts,
    headers: HeaderMap,
    target: PolicyTarget,
    role: Option<String>,
    input: CustomRoleInput,
) -> HttpResult<Response> {
    use crate::storage::iam_policies::CustomRoleChange;
    let account = identity.account(&headers).await?;
    let request_id = request_id()?;
    let status = if role.is_none() {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    let change = CustomRoleChange {
        id: role,
        expected: input.revision.unwrap_or(0),
        title: input.title,
        permissions: input.permissions,
        disabled: input.disabled,
    };
    match store.write_custom_role(&account,target,change,&request_id).await {
        Ok(role) => Ok((status,[("cache-control","no-store".to_owned()),("x-request-id",request_id)],Json(role)).into_response()),
        Err(error) if error.code==FailureCode::StaleGeneration => Ok((
            StatusCode::CONFLICT,
            [("cache-control","no-store".to_owned()),("content-type","application/problem+json".to_owned()),("x-request-id",request_id)],
            Json(json!({"type":"about:blank","title":"IAM role revision conflict","status":409,"failure":error.wire()})),
        ).into_response()),
        Err(error) => Err(HttpError(error)),
    }
}

async fn explain(
    State((store, identity)): State<Accounts>,
    headers: HeaderMap,
    Path(project): Path<String>,
    Json(body): Json<TestPermissions>,
) -> HttpResult<impl IntoResponse> {
    let account = identity.account(&headers).await?;
    let decisions = store
        .explain_iam_permissions(&account, workspace_id(&project)?, body.permissions)
        .await?;
    Ok((
        [("cache-control", "no-store")],
        Json(json!({"decisions":decisions})),
    ))
}
