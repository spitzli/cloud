use super::http::HttpResult;
use spitzli_app_domains::DomainReservations;
use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use serde::Serialize;
use wire::cloud::{AppId, ProjectId};

use crate::{
    domain::{App, Error, Project, Result},
    identity::Identity,
    storage::app_domains::{AppDomain, AppDomainStore, DomainClaim},
};

use super::accounts::request_id;

const DOMAINS_PATH: &str = "/v1/projects/{project}/apps/{app}/domains";
const DOMAIN_PATH: &str = "/v1/projects/{project}/apps/{app}/domains/{domain}";
const VERIFY_PATH: &str = "/v1/projects/{project}/apps/{app}/domains/{domain}/verify";

type StateValues = (Arc<dyn AppDomainStore>, Identity, DomainReservations);

pub fn router(
    store: Arc<dyn AppDomainStore>,
    identity: Identity,
    config: DomainReservations,
) -> Router {
    Router::new()
        .route(DOMAINS_PATH, get(list).post(claim))
        .route(DOMAIN_PATH, axum::routing::delete(remove))
        .route(VERIFY_PATH, post(verify))
        .layer(DefaultBodyLimit::max(1024))
        .with_state((store, identity, config))
}

#[derive(Serialize)]
struct DomainList {
    items: Vec<AppDomain>,
}

fn target(project: String, app: String) -> Result<(Project, App)> {
    Ok((
        Project::parse(Some(ProjectId { value: project }))?,
        App::parse(Some(AppId { value: app }))?,
    ))
}

fn domain_id(raw: &str) -> Result<i64> {
    wire::id::parse(raw).ok_or_else(|| Error::invalid("domain"))
}

async fn list(
    State((store, identity, _)): State<StateValues>,
    Path((project, app)): Path<(String, String)>,
    headers: HeaderMap,
) -> HttpResult<impl IntoResponse> {
    let actor = identity.header(&headers, false).await?;
    let (project, app) = target(project, app)?;
    let items = store.list_app_domains(&actor, project, app).await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(DomainList { items }),
    ))
}

async fn claim(
    State((store, identity, config)): State<StateValues>,
    Path((project, app)): Path<(String, String)>,
    headers: HeaderMap,
    Json(claim): Json<DomainClaim>,
) -> HttpResult<impl IntoResponse> {
    let actor = identity.header(&headers, false).await?;
    let target = target(project, app)?;
    let request_id = request_id()?;
    let domain = store
        .claim_app_domain(&actor, target, claim, config.allow_site, &request_id)
        .await?;
    tracing::info!(%request_id, project = target.0.0, app = target.1.0, "domain claim accepted");
    Ok((
        [
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::HeaderName::from_static("x-request-id"), request_id),
        ],
        Json(domain),
    ))
}

async fn verify(
    State((store, identity, config)): State<StateValues>,
    Path((project, app, id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> HttpResult<impl IntoResponse> {
    let actor = identity.header(&headers, false).await?;
    let target = target(project, app)?;
    let id = domain_id(&id)?;
    let request_id = request_id()?;
    let domain = config
        .verify(&*store, &actor, target, id, &request_id)
        .await?;
    Ok((
        [
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::HeaderName::from_static("x-request-id"), request_id),
        ],
        Json(domain),
    ))
}

async fn remove(
    State((store, identity, _)): State<StateValues>,
    Path((project, app, id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> HttpResult<impl IntoResponse> {
    let actor = identity.header(&headers, false).await?;
    let target = target(project, app)?;
    let id = domain_id(&id)?;
    let request_id = request_id()?;
    store
        .remove_app_domain(&actor, target, id, &request_id)
        .await?;
    tracing::info!(%request_id, project = target.0.0, app = target.1.0, domain = id, "domain removal accepted");
    Ok((
        StatusCode::NO_CONTENT,
        [
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::HeaderName::from_static("x-request-id"), request_id),
        ],
    ))
}
