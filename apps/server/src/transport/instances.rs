//! Organization members manage dedicated instances. The organization in the
//! path only selects; storage checks membership and project IAM for it.
use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    routing::{get, patch, post},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::{
    accounts::{Cursor, request_id},
    http::HttpResult,
    organizations::{id, read_response, write_response},
};
use crate::{
    identity::Identity,
    instances::Keyring,
    storage::{
        AccountStore,
        instances::{InstanceChange, NewInstance},
    },
};

/// The last element is the deletion grace period in seconds.
type Instances = (Arc<dyn AccountStore>, Identity, Arc<Keyring>, i32);

pub fn router(
    store: Arc<dyn AccountStore>,
    identity: Identity,
    keyring: Arc<Keyring>,
    delete_grace_seconds: i32,
) -> Router {
    let base = "/v1/account/organizations/{org}/instances";
    Router::new()
        .route(base, get(list).post(create))
        .route(&format!("{base}/{{instance}}"), get(read).delete(remove))
        .route(&format!("{base}/{{instance}}/values"), patch(change_values))
        .route(
            &format!("{base}/{{instance}}/cancel-delete"),
            post(cancel_delete),
        )
        .route(
            &format!("{base}/{{instance}}/secrets/{{field}}/reveal"),
            post(reveal),
        )
        .route(
            &format!("{base}/{{instance}}/secrets/{{field}}/regenerate"),
            post(regenerate),
        )
        .route(&format!("{base}/{{instance}}/secret-events"), get(events))
        .route("/v1/account/organizations/{org}/offerings", get(catalog))
        .layer(DefaultBodyLimit::max(384 * 1024))
        .with_state((store, identity, keyring, delete_grace_seconds))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    project: String,
    offering: String,
    slug: String,
    /// The active offering revision the form was built from.
    revision: i32,
    #[serde(default)]
    values: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Values {
    expected_generation: i64,
    values: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Regenerate {
    expected_generation: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Delete {
    confirm: String,
}

async fn list(
    State((store, identity, _, grace)): State<Instances>,
    headers: HeaderMap,
    Path(org): Path<String>,
    Query(cursor): Query<Cursor>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    Ok(read_response(
        store
            .instances(&actor, id(&org, "organization")?, cursor.after()?, grace)
            .await?,
    ))
}

async fn read(
    State((store, identity, _, grace)): State<Instances>,
    headers: HeaderMap,
    Path((org, instance)): Path<(String, String)>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    Ok(read_response(
        store
            .instance(
                &actor,
                id(&org, "organization")?,
                id(&instance, "instance")?,
                grace,
            )
            .await?,
    ))
}

async fn create(
    State((store, identity, keyring, _)): State<Instances>,
    headers: HeaderMap,
    Path(org): Path<String>,
    Json(body): Json<Create>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    let created = store
        .create_instance(
            &actor,
            id(&org, "organization")?,
            NewInstance {
                project: id(&body.project, "project")?,
                offering: &body.offering,
                slug: &body.slug,
                revision: body.revision,
                values: &body.values,
            },
            &*keyring,
            &correlation,
        )
        .await?;
    Ok(write_response(
        StatusCode::CREATED,
        correlation,
        Json(created),
    ))
}

async fn change_values(
    State((store, identity, keyring, _)): State<Instances>,
    headers: HeaderMap,
    Path((org, instance)): Path<(String, String)>,
    Json(body): Json<Values>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    let changed = store
        .change_instance(
            &actor,
            id(&org, "organization")?,
            id(&instance, "instance")?,
            InstanceChange::Values {
                expected: body.expected_generation,
                values: &body.values,
            },
            &*keyring,
            &correlation,
        )
        .await?;
    Ok(write_response(StatusCode::OK, correlation, Json(changed)))
}

async fn regenerate(
    State((store, identity, keyring, _)): State<Instances>,
    headers: HeaderMap,
    Path((org, instance, field)): Path<(String, String, String)>,
    Json(body): Json<Regenerate>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    let changed = store
        .change_instance(
            &actor,
            id(&org, "organization")?,
            id(&instance, "instance")?,
            InstanceChange::Regenerate {
                expected: body.expected_generation,
                field: &field,
            },
            &*keyring,
            &correlation,
        )
        .await?;
    Ok(write_response(StatusCode::OK, correlation, Json(changed)))
}

async fn reveal(
    State((store, identity, keyring, _)): State<Instances>,
    headers: HeaderMap,
    Path((org, instance, field)): Path<(String, String, String)>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    let value = store
        .reveal_instance_secret(
            &actor,
            id(&org, "organization")?,
            id(&instance, "instance")?,
            &field,
            &*keyring,
            &correlation,
        )
        .await?;
    Ok(write_response(
        StatusCode::OK,
        correlation,
        Json(json!({ "field": field, "value": value })),
    ))
}

async fn remove(
    State((store, identity, _, grace)): State<Instances>,
    headers: HeaderMap,
    Path((org, instance)): Path<(String, String)>,
    Json(body): Json<Delete>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    let deleting = store
        .delete_instance(
            &actor,
            id(&org, "organization")?,
            id(&instance, "instance")?,
            &body.confirm,
            grace,
            &correlation,
        )
        .await?;
    Ok(write_response(
        StatusCode::ACCEPTED,
        correlation,
        Json(deleting),
    ))
}

async fn cancel_delete(
    State((store, identity, ..)): State<Instances>,
    headers: HeaderMap,
    Path((org, instance)): Path<(String, String)>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let correlation = request_id()?;
    let restored = store
        .cancel_instance_delete(
            &actor,
            id(&org, "organization")?,
            id(&instance, "instance")?,
            &correlation,
        )
        .await?;
    Ok(write_response(StatusCode::OK, correlation, Json(restored)))
}

async fn events(
    State((store, identity, ..)): State<Instances>,
    headers: HeaderMap,
    Path((org, instance)): Path<(String, String)>,
    Query(cursor): Query<Cursor>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    Ok(read_response(
        store
            .instance_secret_events(
                &actor,
                id(&org, "organization")?,
                id(&instance, "instance")?,
                cursor.after()?,
            )
            .await?,
    ))
}

async fn catalog(
    State((store, identity, _, grace)): State<Instances>,
    headers: HeaderMap,
    Path(org): Path<String>,
) -> HttpResult<Response> {
    let actor = identity.account(&headers).await?;
    let mut offerings = store
        .catalog_offerings(&actor, id(&org, "organization")?)
        .await?;
    if let Some(items) = offerings.as_array_mut() {
        for item in items {
            if item["deleteGraceSeconds"].is_null() {
                item["deleteGraceSeconds"] = json!(grace);
            }
        }
    }
    Ok(read_response(json!({ "offerings": offerings })))
}
