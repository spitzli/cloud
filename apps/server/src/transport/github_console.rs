use super::http::HttpResult;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path as RoutePath, State},
    http::{HeaderMap, StatusCode, header},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use wire::cloud::{AppId, FailureCode, ProjectId};

use crate::{
    domain::{App, Error, Project, Result},
    identity::Identity,
    storage::{github_console::ConsoleFlow, github_console::GithubConsoleStore},
};

use super::build_hooks::read_secret;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GithubConsoleConfig {
    console_origin: String,
    client_id: String,
    client_secret_file: PathBuf,
}

impl GithubConsoleConfig {
    pub fn resolve_paths(&mut self, directory: &Path) {
        self.client_secret_file = directory.join(&self.client_secret_file);
    }
}

struct GithubConsole {
    store: Arc<dyn GithubConsoleStore>,
    identity: Identity,
    client: Client,
    config: GithubConsoleConfig,
    redirect: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Begin {
    session: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Complete {
    session: String,
    state: String,
    code: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LinkState {
    linked: bool,
    repository_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Authorization {
    authorization_url: String,
}

type NotCached<T> = ([(header::HeaderName, &'static str); 1], Json<T>);

fn no_cache<T>(value: T) -> NotCached<T> {
    ([(header::CACHE_CONTROL, "no-store")], Json(value))
}

pub fn router(
    store: Arc<dyn GithubConsoleStore>,
    identity: Identity,
    config: GithubConsoleConfig,
) -> anyhow::Result<Router> {
    let console = Url::parse(&config.console_origin)?;
    anyhow::ensure!(
        console.scheme() == "https"
            && console.origin().ascii_serialization() == config.console_origin,
        "GitHub Console requires an exact HTTPS Console origin"
    );
    anyhow::ensure!(
        (1..=128).contains(&config.client_id.len())
            && config
                .client_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')),
        "invalid GitHub App client ID"
    );
    let redirect = console.join("/api/github/callback")?.to_string();
    let client = Client::builder()
        .user_agent("spitzli-cloud-console")
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(4))
        .build()?;
    Ok(Router::new()
        .route(
            "/v1/projects/{project}/apps/{app}/github-connection",
            get(status).delete(unlink),
        )
        .route(
            "/v1/projects/{project}/apps/{app}/github-connection/authorize",
            post(begin),
        )
        .route(
            "/v1/projects/{project}/apps/{app}/github-connection/complete",
            post(complete),
        )
        .layer(DefaultBodyLimit::max(4096))
        .with_state(Arc::new(GithubConsole {
            store,
            identity,
            client,
            config,
            redirect,
        })))
}

fn parse_ids(project: String, app: String) -> Result<(Project, App)> {
    Ok((
        Project::parse(Some(ProjectId { value: project }))?,
        App::parse(Some(AppId { value: app }))?,
    ))
}

async fn status(
    State(github): State<Arc<GithubConsole>>,
    RoutePath((project, app)): RoutePath<(String, String)>,
    headers: HeaderMap,
) -> HttpResult<NotCached<LinkState>> {
    let actor = github.identity.header(&headers, false).await?;
    let (project, app) = parse_ids(project, app)?;
    let (linked, repository_id) = github
        .store
        .github_console_linked(&actor, project, app)
        .await?;
    Ok(no_cache(LinkState {
        linked,
        repository_id: repository_id.to_string(),
    }))
}

async fn begin(
    State(github): State<Arc<GithubConsole>>,
    RoutePath((project, app)): RoutePath<(String, String)>,
    headers: HeaderMap,
    Json(input): Json<Begin>,
) -> HttpResult<NotCached<Authorization>> {
    let actor = github.identity.header(&headers, false).await?;
    let (project, app) = parse_ids(project, app)?;
    let session_hash = opaque_hash(&input.session, "session")?;
    let target = github
        .store
        .github_console_link_target(&actor, project, app)
        .await?;
    let state = URL_SAFE_NO_PAD.encode(random::<32>()?);
    let verifier = URL_SAFE_NO_PAD.encode(random::<32>()?);
    let state_hash = format!("{:x}", Sha256::digest(&state));
    let request_id = hex::encode(random::<16>()?);
    let flow = ConsoleFlow {
        state_hash: &state_hash,
        session_hash: &session_hash,
    };
    github
        .store
        .begin_github_console_link(&actor, &target, &flow, &verifier, &request_id)
        .await?;
    let mut url = Url::parse("https://github.com/login/oauth/authorize")
        .expect("valid GitHub authorize endpoint");
    url.query_pairs_mut().extend_pairs([
        ("client_id", github.config.client_id.as_str()),
        ("redirect_uri", github.redirect.as_str()),
        ("state", state.as_str()),
        (
            "code_challenge",
            &URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier)),
        ),
        ("code_challenge_method", "S256"),
    ]);
    Ok(no_cache(Authorization {
        authorization_url: url.into(),
    }))
}

async fn complete(
    State(github): State<Arc<GithubConsole>>,
    RoutePath((project, app)): RoutePath<(String, String)>,
    headers: HeaderMap,
    Json(input): Json<Complete>,
) -> HttpResult<NotCached<LinkState>> {
    let actor = github.identity.header(&headers, false).await?;
    let (project, app) = parse_ids(project, app)?;
    let session_hash = opaque_hash(&input.session, "session")?;
    let state_hash = opaque_hash(&input.state, "state")?;
    if !(1..=256).contains(&input.code.len())
        || !input.code.bytes().all(|byte| byte.is_ascii_alphanumeric())
    {
        return Err(Error::invalid("code").into());
    }
    let target = github
        .store
        .github_console_link_target(&actor, project, app)
        .await?;
    let flow = ConsoleFlow {
        state_hash: &state_hash,
        session_hash: &session_hash,
    };
    let (verifier, request_id) = github
        .store
        .claim_github_console_link(&actor, &target, &flow)
        .await?;
    let (github_app, installation, repo) = target.reporting.github_ids();
    let verified = tokio::time::timeout(
        Duration::from_secs(6),
        verify_repository(
            &github,
            &input.code,
            &verifier,
            github_app,
            installation,
            repo,
        ),
    )
    .await
    .unwrap_or_else(|_| Err(FailureCode::Unavailable.into()));
    if let Err(error) = verified {
        tracing::warn!(project=project.0, app=app.0, request_id, code = %error, "GitHub Console authorization failed");
        return Err(error.into());
    }
    github
        .store
        .confirm_github_console_link(&actor, &target, &flow)
        .await?;
    Ok(no_cache(LinkState {
        linked: true,
        repository_id: repo.to_string(),
    }))
}

async fn unlink(
    State(github): State<Arc<GithubConsole>>,
    RoutePath((project, app)): RoutePath<(String, String)>,
    headers: HeaderMap,
) -> HttpResult<StatusCode> {
    let actor = github.identity.header(&headers, false).await?;
    let (project, app) = parse_ids(project, app)?;
    let target = github
        .store
        .github_console_link_target(&actor, project, app)
        .await?;
    github
        .store
        .unlink_github_console(&actor, &target, &hex::encode(random::<16>()?))
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut value = [0; N];
    getrandom::fill(&mut value).map_err(|_| FailureCode::Unavailable)?;
    Ok(value)
}

fn opaque_hash(value: &str, field: &'static str) -> Result<String> {
    if value.len() != 43
        || !URL_SAFE_NO_PAD
            .decode(value)
            .is_ok_and(|bytes| bytes.len() == 32)
    {
        return Err(Error::invalid(field));
    }
    Ok(format!("{:x}", Sha256::digest(value)))
}

#[derive(Deserialize)]
struct GitHubAccess {
    access_token: Option<String>,
    token_type: Option<String>,
}

#[derive(Deserialize)]
struct Installations {
    installations: Vec<Installation>,
}

#[derive(Deserialize)]
struct Installation {
    id: u64,
    app_id: u64,
    suspended_at: Option<String>,
}

#[derive(Deserialize)]
struct Repositories {
    repositories: Vec<Repository>,
}

#[derive(Deserialize)]
struct Repository {
    id: u64,
}

async fn verify_repository(
    github: &GithubConsole,
    code: &str,
    verifier: &str,
    app_id: u64,
    installation_id: u64,
    repo: u64,
) -> Result<()> {
    let secret = read_secret(&github.config.client_secret_file)
        .await
        .ok_or(FailureCode::Unavailable)?;
    let secret = std::str::from_utf8(&secret).map_err(|_| FailureCode::Unavailable)?;
    let access: GitHubAccess = github_json(
        github
            .client
            .post("https://github.com/login/oauth/access_token")
            .header("Accept", "application/json")
            .form(&[
                ("client_id", github.config.client_id.as_str()),
                ("client_secret", secret),
                ("code", code),
                ("redirect_uri", github.redirect.as_str()),
                ("code_verifier", verifier),
            ]),
    )
    .await?;
    let token = access
        .access_token
        .filter(|token| !token.is_empty())
        .ok_or(FailureCode::Forbidden)?;
    if !access
        .token_type
        .is_some_and(|kind| kind.eq_ignore_ascii_case("bearer"))
    {
        return Err(FailureCode::Forbidden.into());
    }
    let origin = "https://api.github.com";
    if !has_installation(&github.client, origin, &token, app_id, installation_id).await? {
        return Err(FailureCode::Forbidden.into());
    }
    if has_repo(&github.client, origin, &token, installation_id, repo).await? {
        Ok(())
    } else {
        Err(FailureCode::Forbidden.into())
    }
}

const PAGE_SIZE: usize = 100;
const MAX_PAGES: usize = 10;
const RESPONSE_LIMIT: usize = 2 * 1024 * 1024;

async fn has_installation(
    client: &Client,
    origin: &str,
    token: &str,
    app_id: u64,
    installation_id: u64,
) -> Result<bool> {
    for page in 1..=MAX_PAGES {
        let listing: Installations =
            github_page(client, origin, token, "/user/installations", page).await?;
        if listing.installations.iter().any(|entry| {
            entry.id == installation_id && entry.app_id == app_id && entry.suspended_at.is_none()
        }) {
            return Ok(true);
        }
        if listing.installations.len() < PAGE_SIZE {
            return Ok(false);
        }
    }
    Ok(false)
}

async fn has_repo(
    client: &Client,
    origin: &str,
    token: &str,
    installation_id: u64,
    repo: u64,
) -> Result<bool> {
    let path = format!("/user/installations/{installation_id}/repositories");
    for page in 1..=MAX_PAGES {
        let listing: Repositories = github_page(client, origin, token, &path, page).await?;
        if listing.repositories.iter().any(|entry| entry.id == repo) {
            return Ok(true);
        }
        if listing.repositories.len() < PAGE_SIZE {
            return Ok(false);
        }
    }
    Ok(false)
}

async fn github_page<T: DeserializeOwned>(
    client: &Client,
    origin: &str,
    token: &str,
    path: &str,
    page: usize,
) -> Result<T> {
    github_json(
        client
            .get(format!("{origin}{path}?per_page={PAGE_SIZE}&page={page}"))
            .bearer_auth(token)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2026-03-10"),
    )
    .await
}

async fn github_json<T: DeserializeOwned>(request: reqwest::RequestBuilder) -> Result<T> {
    let mut response = request.send().await.map_err(|_| FailureCode::Unavailable)?;
    match response.status() {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => {
            return Err(FailureCode::Forbidden.into());
        }
        status if !status.is_success() => return Err(FailureCode::Unavailable.into()),
        _ => {}
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| FailureCode::Unavailable)?
    {
        if bytes.len() + chunk.len() > RESPONSE_LIMIT {
            return Err(FailureCode::Unavailable.into());
        }
        bytes.extend(chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| FailureCode::Unavailable.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn linking_proves_the_exact_app_installation_and_repository() -> anyhow::Result<()> {
        let api = Router::new()
            .route(
                "/user/installations",
                get(|headers: HeaderMap| async move {
                    assert_eq!(headers[header::AUTHORIZATION], "Bearer scoped-user-token");
                    Json(json!({"installations":[
                        {"id": 20, "app_id": 10, "suspended_at": null},
                        {"id": 21, "app_id": 10, "suspended_at": "2026-01-01"},
                        {"id": 22, "app_id": 11, "suspended_at": null}
                    ]}))
                }),
            )
            .route(
                "/user/installations/20/repositories",
                get(|| async { Json(json!({"repositories":[{"id":30}]})) }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let origin = format!("http://{}", listener.local_addr()?);
        let fake = tokio::spawn(async move { axum::serve(listener, api).await });
        let client = Client::builder().no_proxy().build()?;
        let token = "scoped-user-token";
        assert!(has_installation(&client, &origin, token, 10, 20).await?);
        assert!(!has_installation(&client, &origin, token, 10, 21).await?);
        assert!(!has_installation(&client, &origin, token, 10, 22).await?);
        assert!(has_repo(&client, &origin, token, 20, 30).await?);
        assert!(!has_repo(&client, &origin, token, 20, 31).await?);
        fake.abort();
        Ok(())
    }
}
