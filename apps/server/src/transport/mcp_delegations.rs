use super::accounts::Cursor;
use super::http::HttpResult;
use std::{
    path::{Path as FilePath, PathBuf},
    sync::Arc,
};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{delete, post},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use wire::cloud::FailureCode;

use super::build_hooks::read_secret;
use crate::{
    domain::{Error, Result},
    identity::{Actor, Identity},
    storage::{
        mcp_delegations::{Delegation, DelegationStore, MAX_PROJECTS, READ},
        workspaces::AccountPage,
    },
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct McpDelegationConfig {
    pub client_id: String,
    login_secret_file: PathBuf,
    token_secret_file: PathBuf,
}

impl McpDelegationConfig {
    pub fn resolve_paths(&mut self, directory: &FilePath) {
        self.login_secret_file = directory.join(&self.login_secret_file);
        self.token_secret_file = directory.join(&self.token_secret_file);
    }
}

struct Delegations {
    store: Arc<dyn DelegationStore>,
    identity: Identity,
    client_id: String,
    login_key: [u8; 32],
    token_key: [u8; 32],
}

pub async fn router(
    store: Arc<dyn DelegationStore>,
    identity: Identity,
    config: McpDelegationConfig,
) -> anyhow::Result<Router> {
    anyhow::ensure!(
        (1..=256).contains(&config.client_id.len())
            && config.client_id.bytes().all(|byte| byte.is_ascii_graphic()),
        "invalid MCP delegation client"
    );
    let login_key = bridge_key(&config.login_secret_file)
        .await
        .ok_or_else(|| anyhow::anyhow!("invalid MCP delegation login credential"))?;
    let token_key = bridge_key(&config.token_secret_file)
        .await
        .ok_or_else(|| anyhow::anyhow!("invalid MCP delegation token credential"))?;
    anyhow::ensure!(
        login_key != token_key,
        "MCP login and token bridges require distinct credentials"
    );
    Ok(Router::new()
        .route("/internal/mcp-delegations/projects", post(projects))
        .route("/internal/mcp-delegations/register", post(register))
        .route("/internal/mcp-delegations/activate", post(activate))
        .route("/v1/account/mcp-delegations", axum::routing::get(list))
        .route("/v1/account/mcp-delegations/{id}", delete(revoke))
        .layer(DefaultBodyLimit::max(16_384))
        .with_state(Arc::new(Delegations {
            store,
            identity,
            client_id: config.client_id,
            login_key,
            token_key,
        })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProjectQuery {
    subject: String,
    after: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Register {
    subject: String,
    auth_request: String,
    code_hash: String,
    projects: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Activate {
    code_hash: String,
    access_token: String,
}

impl Delegations {
    fn login_actor(&self, subject: String) -> Result<Actor> {
        if !(1..=256).contains(&subject.len()) {
            return Err(Error::invalid("subject"));
        }
        Ok(Actor {
            issuer: self.identity.issuer().to_owned(),
            subject,
            expiry: u64::MAX,
            scopes: Some(vec![READ.to_owned()]),
            mcp_token_hash: None,
        })
    }
}

async fn bridge_key(path: &FilePath) -> Option<[u8; 32]> {
    let secret = read_secret(path).await?;
    (32..=128)
        .contains(&secret.len())
        .then(|| Sha256::digest(secret).into())
}

fn bridge(headers: &HeaderMap, key: &[u8; 32]) -> Result<()> {
    let bearer = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|value| (32..=128).contains(&value.len()))
        .ok_or(FailureCode::Unauthenticated)?;
    let digest: [u8; 32] = Sha256::digest(bearer).into();
    if !bool::from(subtle::ConstantTimeEq::ct_eq(&digest[..], &key[..])) {
        return Err(FailureCode::Unauthenticated.into());
    }
    Ok(())
}

fn request_id() -> Result<String> {
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|_| FailureCode::Unavailable)?;
    Ok(hex::encode(random))
}

fn hash(input: &str) -> Result<[u8; 32]> {
    let mut digest = [0; 32];
    hex::decode_to_slice(input, &mut digest).map_err(|_| Error::invalid("codeHash"))?;
    Ok(digest)
}

fn decimal(value: &str, field: &'static str) -> Result<i64> {
    wire::id::parse(value).ok_or_else(|| Error::invalid(field))
}

async fn projects(
    State(state): State<Arc<Delegations>>,
    headers: HeaderMap,
    Json(query): Json<ProjectQuery>,
) -> HttpResult<impl IntoResponse> {
    bridge(&headers, &state.login_key)?;
    let actor = state.login_actor(query.subject)?;
    let after = query
        .after
        .as_deref()
        .map_or(Ok(0), |value| decimal(value, "after"))?;
    Ok((
        [("cache-control", "no-store")],
        Json(state.store.delegation_projects(&actor, after).await?),
    ))
}

async fn register(
    State(state): State<Arc<Delegations>>,
    headers: HeaderMap,
    Json(input): Json<Register>,
) -> HttpResult<StatusCode> {
    bridge(&headers, &state.login_key)?;
    let actor = state.login_actor(input.subject)?;
    if !(1..=MAX_PROJECTS).contains(&input.projects.len())
        || input.auth_request.len() > 200
        || !input
            .auth_request
            .strip_prefix("V2_")
            .is_some_and(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return Err(Error::invalid("delegation").into());
    }
    let mut projects = input
        .projects
        .iter()
        .map(|value| decimal(value, "projects"))
        .collect::<Result<Vec<_>>>()?;
    projects.sort_unstable();
    projects.dedup();
    state
        .store
        .register_delegation(
            &actor,
            &state.client_id,
            &input.auth_request,
            &hash(&input.code_hash)?,
            &projects,
            &request_id()?,
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn activate(
    State(state): State<Arc<Delegations>>,
    headers: HeaderMap,
    Json(input): Json<Activate>,
) -> HttpResult<impl IntoResponse> {
    bridge(&headers, &state.token_key)?;
    let actor = state
        .identity
        .bearer(Some(&format!("Bearer {}", input.access_token)), true)
        .await?;
    let expires_in = state
        .store
        .activate_delegation(
            actor,
            &state.client_id,
            &hash(&input.code_hash)?,
            &request_id()?,
        )
        .await?;
    Ok((
        [("cache-control", "no-store")],
        Json(serde_json::json!({ "expiresIn": expires_in })),
    ))
}

async fn list(
    State(state): State<Arc<Delegations>>,
    headers: HeaderMap,
    Query(cursor): Query<Cursor>,
) -> HttpResult<impl IntoResponse> {
    let actor = state.identity.account(&headers).await?;
    let page = cursor.page()?;
    delegation_response(state.store.account_delegations(&actor, page).await?)
}

fn delegation_response(result: AccountPage<Delegation>) -> HttpResult<axum::response::Response> {
    let mut response = ([("cache-control", "no-store")], Json(result.items)).into_response();
    if let Some(next) = result.next_cursor {
        response.headers_mut().insert(
            "x-next-cursor",
            next.parse().map_err(|_| FailureCode::Unavailable)?,
        );
    }
    Ok(response)
}

async fn revoke(
    State(state): State<Arc<Delegations>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> HttpResult<StatusCode> {
    let actor = state.identity.account(&headers).await?;
    state
        .store
        .revoke_delegation(&actor, decimal(&id, "delegation")?, &request_id()?)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

    #[tokio::test]
    async fn pagination_preserves_array_and_only_signals_more_rows() {
        let Query(cursor) =
            Query::<Cursor>::try_from_uri(&"/?after=7&pageSize=1".parse().unwrap()).unwrap();
        let page = cursor.page().unwrap();
        assert_eq!(page.after, 7);
        for count in 0..=2 {
            let items = (8..8 + count)
                .map(|id| Delegation {
                    id: id.to_string(),
                    client_id: "client".into(),
                    project_ids: vec![],
                    expires_at: 0,
                    revoked: false,
                    active: true,
                })
                .collect();
            let response = delegation_response(AccountPage::new(page, items, |d| &d.id)).unwrap();
            assert_eq!(
                response
                    .headers()
                    .get("x-next-cursor")
                    .map(|v| v.to_str().unwrap()),
                (count == 2).then_some("8")
            );
            let body = to_bytes(response.into_body(), 1024).await.unwrap();
            let items: Vec<serde_json::Value> = serde_json::from_slice(&body).unwrap();
            assert_eq!(items.len(), count.min(1));
            if count > 0 {
                assert_eq!(items[0]["id"], "8");
            }
        }
    }
}
