use super::http::HttpResult;
use std::{
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::Path as FilePath,
    sync::Arc,
    time::Duration,
};

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::{Path, State},
    http::{HeaderMap, Request, StatusCode, header},
    routing::{get, post},
};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use tracing::Instrument as _;
use wire::cloud::{AppId, BuildId, FailureCode, ProjectId};

use crate::{
    domain::{App, Build, Error, Project},
    identity::Identity,
    storage::{WebhookDelivery, app_builds::BuildStore, build_logs::BuildLogStore},
    telemetry,
};

mod github;
mod gitlab;

pub fn webhook_router(store: Arc<dyn BuildStore>) -> Router {
    Router::new()
        .route("/v1/webhooks/{integration}/{project}", post(receive))
        .with_state(store)
}

pub fn logs_router(store: Arc<dyn BuildLogStore>, identity: Identity) -> Router {
    Router::new()
        .route(
            "/v1/projects/{project}/apps/{app}/builds/{build}/logs",
            get(build_logs),
        )
        .with_state((store, identity))
}

struct Push<'a> {
    delivery: &'a str,
    repository_id: u64,
    branch: String,
    commit: String,
}

async fn receive(
    State(store): State<Arc<dyn BuildStore>>,
    Path((integration, project)): Path<(String, String)>,
    request: Request<Body>,
) -> HttpResult<StatusCode> {
    let project = Project::parse(Some(ProjectId { value: project }))?;
    let config = store
        .webhook(project, &integration)
        .ok_or(FailureCode::Unauthenticated)?;
    let (parts, body) = request.into_parts();
    if single_header(&parts.headers, "content-type").and_then(|value| value.split(';').next())
        != Some("application/json")
    {
        return Err(Error::invalid("contentType").into());
    }
    let bytes =
        match tokio::time::timeout(Duration::from_secs(5), to_bytes(body, 1024 * 1024)).await {
            Ok(Ok(bytes)) => bytes,
            Ok(Err(_)) => return Ok(StatusCode::PAYLOAD_TOO_LARGE),
            Err(_) => return Ok(StatusCode::REQUEST_TIMEOUT),
        };
    let secret = tokio::time::timeout(
        Duration::from_secs(2),
        read_secret(&config.settings.secret_file),
    )
    .await
    .map_err(|_| FailureCode::Unavailable)?
    .ok_or(FailureCode::Unavailable)?;
    let push = match integration.as_str() {
        "github" => github::receive(&parts.headers, &secret, &bytes)?,
        "gitlab" => gitlab::receive(&parts.headers, &secret, &bytes, &config.repository_url)?,
        _ => return Err(FailureCode::Unauthenticated.into()),
    };
    let Some(push) = push else {
        return Ok(StatusCode::NO_CONTENT);
    };
    if push.repository_id != config.settings.repository_id {
        return Err(FailureCode::Forbidden.into());
    }
    if push.branch != config.branch {
        return Ok(StatusCode::NO_CONTENT);
    }
    if !provider::validate_commit(&push.commit) || push.commit.bytes().all(|byte| byte == b'0') {
        return Err(Error::invalid("commit").into());
    }
    let app = App::parse(Some(AppId {
        value: config.settings.app.clone(),
    }))?;
    let payload = format!("{:x}", Sha256::digest(&bytes));
    let span = tracing::info_span!(
        target: "spitzli.telemetry",
        "deploy.webhook",
        http.route = "/v1/webhooks/{integration}/{project}",
        http.request.method = "POST"
    );
    let trace_id = telemetry::trace_id(&span).unwrap_or_default();
    let result = async {
        let queue = tracing::info_span!(target: "spitzli.telemetry", "deploy.queue.build");
        let traceparent = telemetry::traceparent(&queue);
        let result = store
            .enqueue_webhook_build(
                project,
                app,
                &push.commit,
                WebhookDelivery {
                    integration: &config.integration,
                    id: push.delivery,
                    payload_sha256: &payload,
                    traceparent: traceparent.as_deref(),
                },
            )
            .instrument(queue)
            .await;
        tracing::info!(project = project.0, app = app.0, adapter = %integration, integration = %config.integration, delivery = push.delivery,
            %trace_id, outcome = ?result.as_ref().err().map(|error| error.code), "authenticated webhook push");
        result
    }
    .instrument(span)
    .await;
    Ok(if result?.is_some() {
        StatusCode::ACCEPTED
    } else {
        StatusCode::NO_CONTENT
    })
}

fn single_header<'a>(headers: &'a HeaderMap, name: &'static str) -> Option<&'a str> {
    let values = headers.get_all(name);
    let mut values = values.iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

pub(super) async fn read_secret(path: &FilePath) -> Option<Vec<u8>> {
    let file = tokio::fs::File::open(path).await.ok()?;
    let metadata = file.metadata().await.ok()?;
    if !metadata.is_file()
        || metadata.uid() != rustix::process::geteuid().as_raw()
        || metadata.permissions().mode() & 0o077 != 0
    {
        return None;
    }
    let mut bytes = Vec::new();
    if file.take(4097).read_to_end(&mut bytes).await.ok()? > 4096 {
        return None;
    }
    while matches!(bytes.last(), Some(b'\n' | b'\r')) {
        bytes.pop();
    }
    (bytes.len() >= 32).then_some(bytes)
}

async fn build_logs(
    State((store, identity)): State<(Arc<dyn BuildLogStore>, Identity)>,
    Path((project, app, build)): Path<(String, String, String)>,
    headers: axum::http::HeaderMap,
) -> HttpResult<impl axum::response::IntoResponse> {
    let actor = identity.header(&headers, false).await?;
    let project = Project::parse(Some(ProjectId { value: project }))?;
    let app = App::parse(Some(AppId { value: app }))?;
    let build = Build::parse(Some(BuildId { value: build }))?;
    let mut request_id = [0u8; 16];
    getrandom::fill(&mut request_id).map_err(|_| FailureCode::Unavailable)?;
    let request_id = hex::encode(request_id);
    let result = store
        .read_build_log(&actor, project, app, build, request_id.clone())
        .await;
    tracing::info!(%request_id, build = build.0, project = project.0,
        outcome = ?result.as_ref().err().map(|error| error.code), "build log read");
    Ok(([(header::CACHE_CONTROL, "no-store")], axum::Json(result?)))
}
