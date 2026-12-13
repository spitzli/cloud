use super::http::HttpResult;
use std::{sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, header},
    response::IntoResponse,
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use cache::Cache;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wire::cloud::{FailureCode, ProjectId};

use super::accounts::{request_id, workspace_id};
use crate::{
    domain::{Error, Project, Result},
    storage::{
        workload_exchange::WorkloadExchangeStore,
        workload_exchange::{ExchangeTarget, VerifiedWorkload, WorkloadCredential},
    },
};

mod github;
#[cfg(test)]
mod tests;

const TOKEN_PREFIX: &str = "wif1_";
pub(super) const IMPERSONATION_PREFIX: &str = "sat1_";

/// Availability of the optional exchange data plane for an account catalog.
#[derive(Clone, Copy)]
pub struct Availability(pub bool);

#[derive(Clone)]
struct Exchange {
    store: Arc<dyn WorkloadExchangeStore>,
    github: Arc<github::Verifier>,
}

pub fn router(
    store: Arc<dyn WorkloadExchangeStore>,
    cache: Arc<dyn Cache>,
) -> anyhow::Result<Router> {
    Ok(routes(store, github::Verifier::new(cache)?))
}

fn routes(store: Arc<dyn WorkloadExchangeStore>, github: github::Verifier) -> Router {
    Router::new()
        .route("/v1/workload-identity/token", post(exchange))
        .route("/v1/workload-identity/projects/{project}/apps", get(apps))
        .layer(DefaultBodyLimit::max(16_384))
        .with_state(Exchange {
            store,
            github: Arc::new(github),
        })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Assertion {
    workspace: String,
    provider: String,
    binding: String,
    assertion: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Token {
    access_token: String,
    token_type: &'static str,
    expires_in: u64,
    project: String,
    scope: &'static str,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AppsQuery {
    after: Option<String>,
}

async fn exchange(
    State(exchange): State<Exchange>,
    Json(input): Json<Assertion>,
) -> HttpResult<impl IntoResponse> {
    let target = ExchangeTarget {
        workspace: workspace_id(&input.workspace)?,
        provider: wire::id::parse(&input.provider).ok_or_else(|| Error::invalid("provider"))?,
        binding: wire::id::parse(&input.binding).ok_or_else(|| Error::invalid("binding"))?,
    };
    let request = request_id()?;
    let kid = github::key_id(&input.assertion)?;
    let outcome = exchange
        .issue(target, &input.assertion, &kid, &request)
        .await;
    match outcome {
        Ok(token) => Ok((response_headers(request), Json(token))),
        Err(error) => {
            tracing::debug!(workspace = target.workspace, provider = target.provider, binding = target.binding,
                request_id = request, code = %error, "workload token exchange denied");
            Err(error.into())
        }
    }
}

impl Exchange {
    async fn issue(
        &self,
        target: ExchangeTarget,
        assertion: &str,
        kid: &str,
        request_id: &str,
    ) -> Result<Token> {
        let (audience, claims) = tokio::time::timeout(Duration::from_secs(3), async {
            let audience = self.store.workload_exchange_audience(target).await?;
            let claims = self.github.verify(assertion, kid, &audience).await?;
            Ok::<_, Error>((audience, claims))
        })
        .await
        .map_err(|_| FailureCode::Unavailable)??;
        let mut random = [0; 32];
        getrandom::fill(&mut random).map_err(|_| FailureCode::Unavailable)?;
        let access_token = format!("{TOKEN_PREFIX}{}", URL_SAFE_NO_PAD.encode(random));
        let token_hash = Sha256::digest(access_token.as_bytes()).into();
        let proof = VerifiedWorkload {
            audience: &audience,
            repository_owner: &claims.repository_owner_id,
            repository: &claims.repository_id,
            subject: &claims.sub,
            expiry: claims.exp,
            assertion_hash: Sha256::digest(assertion.as_bytes()).into(),
            assertion_id_hash: Sha256::digest(claims.jti.as_bytes()).into(),
        };
        let (project, expires_in) = self
            .store
            .issue_workload_token(target, proof, &token_hash, request_id)
            .await?;
        tracing::info!(
            workspace = target.workspace,
            provider = target.provider,
            binding = target.binding,
            project,
            request_id,
            "workload token issued"
        );
        Ok(Token {
            access_token,
            token_type: "Bearer",
            expires_in,
            project: project.to_string(),
            scope: "apps.read",
        })
    }
}

async fn apps(
    State(exchange): State<Exchange>,
    headers: HeaderMap,
    Path(project): Path<String>,
    Query(query): Query<AppsQuery>,
) -> HttpResult<impl IntoResponse> {
    let (token_hash, impersonated) = token_hash(&headers)?;
    let credential = if impersonated {
        WorkloadCredential::Impersonated(&token_hash)
    } else {
        WorkloadCredential::Federated(&token_hash)
    };
    let project = Project::parse(Some(ProjectId { value: project }))?;
    let after = query.after.as_deref().map_or(Ok(0), |value| {
        wire::id::parse(value).ok_or_else(|| Error::invalid("after"))
    })?;
    let request = request_id()?;
    let page = tokio::time::timeout(
        Duration::from_secs(5),
        exchange
            .store
            .workload_apps(credential, project, after, &request),
    )
    .await
    .map_err(|_| FailureCode::Unavailable)??;
    Ok((response_headers(request), Json(page)))
}

pub(super) fn token_hash(headers: &HeaderMap) -> Result<([u8; 32], bool)> {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .ok_or(FailureCode::Unauthenticated)?;
    let (encoded, impersonated) = token
        .strip_prefix(TOKEN_PREFIX)
        .map(|value| (value, false))
        .or_else(|| {
            token
                .strip_prefix(IMPERSONATION_PREFIX)
                .map(|value| (value, true))
        })
        .ok_or(FailureCode::Unauthenticated)?;
    if encoded.len() != 43
        || !URL_SAFE_NO_PAD
            .decode(encoded)
            .is_ok_and(|bytes| bytes.len() == 32)
    {
        return Err(FailureCode::Unauthenticated.into());
    }
    Ok((Sha256::digest(token.as_bytes()).into(), impersonated))
}

fn response_headers(request: String) -> [(&'static str, String); 2] {
    [
        ("cache-control", "no-store".to_owned()),
        ("x-request-id", request),
    ]
}
