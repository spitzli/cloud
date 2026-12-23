use std::{
    os::unix::fs::MetadataExt,
    path::Path,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use reqwest::{Client, Method, StatusCode, Url};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use wire::cloud::{BuildState, OperationState};

use super::{ReportTarget, render_details};
use crate::storage::{ReportJob, ReportKind};

const CHECK_NAME: &str = "Spitzli Build";
const PAGE_SIZE: usize = 100;
const MAX_PAGES: usize = 10;
const MAX_KEY: u64 = 16_384;
const MAX_RESPONSE: usize = 4 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub(super) enum ReportError {
    #[error("invalid GitHub App key or JWT")]
    Key,
    #[error("GitHub API did not respond")]
    Network,
    #[error("GitHub report timed out")]
    Timeout,
    #[error("GitHub API returned HTTP {0}")]
    Http(StatusCode),
    #[error("GitHub API rate limited the reporter for {0:?}")]
    RateLimited(Duration),
    #[error("unexpected GitHub API response")]
    Response,
    #[error("GitHub report recovery exceeded the search limit")]
    SearchLimit,
}

type Result<T> = std::result::Result<T, ReportError>;

struct Token {
    value: String,
    refresh_after: Instant,
}

pub(super) struct Reporter<'a> {
    client: Client,
    origin: Url,
    target: &'a ReportTarget,
    tokens: [Option<Token>; 2],
    retry_after: Option<Instant>,
}

#[derive(Serialize)]
struct Claims {
    iat: u64,
    exp: u64,
    iss: String,
}

#[derive(Deserialize)]
struct RemoteId {
    id: i64,
}

#[derive(Deserialize)]
struct Repository {
    id: u64,
    name: String,
    owner: Owner,
}

#[derive(Deserialize)]
struct InstallationRepositories {
    total_count: u64,
    repositories: Vec<Repository>,
}

#[derive(Deserialize)]
struct Owner {
    login: String,
}

#[derive(Deserialize)]
struct CheckRuns {
    check_runs: Vec<CheckRun>,
}

#[derive(Deserialize)]
struct CheckRun {
    id: i64,
    name: String,
    head_sha: String,
    external_id: Option<String>,
    app: Option<RemoteId>,
}

#[derive(Deserialize)]
struct Deployment {
    id: i64,
    sha: String,
    environment: String,
    payload: Value,
    performed_via_github_app: Option<RemoteId>,
}

#[derive(Deserialize)]
struct DeploymentStatus {
    state: String,
    log_url: Option<String>,
    environment_url: Option<String>,
    performed_via_github_app: Option<RemoteId>,
}

pub(super) fn client() -> anyhow::Result<Client> {
    Ok(Client::builder()
        .user_agent("spitzli-cloud-github-reporter")
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(10))
        .build()?)
}

impl<'a> Reporter<'a> {
    pub(super) fn new(client: Client, target: &'a ReportTarget) -> Self {
        Self {
            client,
            origin: Url::parse("https://api.github.com").expect("valid GitHub API origin"),
            target,
            tokens: [None, None],
            retry_after: None,
        }
    }

    pub(super) fn ready(&self) -> bool {
        self.retry_after.is_none_or(|retry| Instant::now() >= retry)
    }

    pub(super) async fn send(&mut self, job: &ReportJob) -> Result<i64> {
        let result = self.send_authenticated(job).await;
        match result {
            Err(ReportError::Http(StatusCode::UNAUTHORIZED)) => {
                self.tokens[job.kind as usize] = None
            }
            Err(ReportError::RateLimited(delay)) => self.retry_after = Some(Instant::now() + delay),
            _ => {}
        }
        result
    }

    async fn send_authenticated(&mut self, job: &ReportJob) -> Result<i64> {
        let token_slot = job.kind as usize;
        if self.tokens[token_slot]
            .as_ref()
            .is_none_or(|token| Instant::now() >= token.refresh_after)
        {
            self.tokens[token_slot] = Some(self.mint(job.kind).await?);
        }
        self.publish(job).await
    }

    async fn publish(&self, job: &ReportJob) -> Result<i64> {
        let scope: InstallationRepositories = self
            .request(
                job.kind,
                Method::GET,
                "installation/repositories",
                &[("per_page", "2")],
                None,
            )
            .await?;
        let [repo] = scope.repositories.as_slice() else {
            return Err(ReportError::Response);
        };
        if scope.total_count != 1
            || repo.id != self.target.repository_id
            || !repo_name(&repo.owner.login)
            || !repo_name(&repo.name)
        {
            return Err(ReportError::Response);
        }
        let repo = format!("repos/{}/{}", repo.owner.login, repo.name);
        let details =
            self.target.config.details_url.as_deref().map(|template| {
                render_details(template, job.project.0, self.target.app, job.build)
            });
        let external_id = format!(
            "spitzli:{}:{}:{}",
            job.project.0, self.target.app, job.build
        );
        match job.kind {
            ReportKind::Check => {
                self.check(&repo, job, details.as_deref(), &external_id)
                    .await
            }
            ReportKind::Deployment => {
                self.deployment(&repo, job, details.as_deref(), &external_id)
                    .await
            }
        }
    }

    async fn mint(&self, kind: ReportKind) -> Result<Token> {
        let config = &self.target.config;
        let key = app_key(&config.private_key_file).await?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| ReportError::Key)?
            .as_secs();
        let jwt = encode(
            &Header::new(Algorithm::RS256),
            &Claims {
                iat: now.saturating_sub(60),
                exp: now + 540,
                iss: config.app_id.to_string(),
            },
            &key,
        )
        .map_err(|_| ReportError::Key)?;
        let url = self
            .origin
            .join(&format!(
                "app/installations/{}/access_tokens",
                config.installation_id
            ))
            .map_err(|_| ReportError::Response)?;
        #[derive(Deserialize)]
        struct Access {
            token: String,
        }
        let permissions = match kind {
            ReportKind::Check => json!({"checks": "write"}),
            ReportKind::Deployment => json!({"deployments": "write"}),
        };
        let access: Access = send(self.client.post(url).bearer_auth(jwt).json(&json!({
            "repository_ids": [self.target.repository_id],
            "permissions": permissions,
        })))
        .await?;
        if access.token.is_empty() {
            return Err(ReportError::Response);
        }
        Ok(Token {
            value: access.token,
            refresh_after: Instant::now() + Duration::from_secs(40 * 60),
        })
    }

    async fn check(
        &self,
        repo: &str,
        job: &ReportJob,
        details: Option<&str>,
        external_id: &str,
    ) -> Result<i64> {
        let name = CHECK_NAME;
        let (status, conclusion, summary) = match BuildState::try_from(job.state) {
            Ok(BuildState::Queued) => ("queued", None, "Build accepted by Spitzli."),
            Ok(BuildState::Running) => ("in_progress", None, "Spitzli is building this commit."),
            Ok(BuildState::DeploymentQueued) => (
                "completed",
                Some("success"),
                "Image built and handed off for rollout.",
            ),
            Ok(BuildState::Failed) => (
                "completed",
                Some("failure"),
                if details.is_some() {
                    "The Spitzli build failed. Open Details for the build result."
                } else {
                    "The Spitzli build failed."
                },
            ),
            _ => return Err(ReportError::Response),
        };
        let mut body = json!({
            "name": name, "status": status, "external_id": external_id,
            "output": {"title": name, "summary": summary},
        });
        if let Some(details) = details {
            body["details_url"] = json!(details);
        }
        if let Some(conclusion) = conclusion {
            body["conclusion"] = json!(conclusion);
        }
        let path = format!("{repo}/check-runs");
        let known_id = match job.remote_id {
            Some(id) => Some(id),
            None => self.find_check(repo, &job.commit, external_id).await?,
        };
        if let Some(id) = known_id {
            let updated: RemoteId = self
                .request(
                    job.kind,
                    Method::PATCH,
                    &format!("{path}/{id}"),
                    &[],
                    Some(body),
                )
                .await?;
            return if updated.id == id {
                Ok(id)
            } else {
                Err(ReportError::Response)
            };
        }
        body["head_sha"] = json!(job.commit);
        let created: RemoteId = self
            .request(job.kind, Method::POST, &path, &[], Some(body))
            .await?;
        positive_id(created.id)
    }

    async fn find_check(&self, repo: &str, commit: &str, external_id: &str) -> Result<Option<i64>> {
        let path = format!("{repo}/commits/{commit}/check-runs");
        for page in 1..=MAX_PAGES {
            let result: CheckRuns = self
                .request(
                    ReportKind::Check,
                    Method::GET,
                    &path,
                    &[
                        ("filter", "all"),
                        ("check_name", CHECK_NAME),
                        ("per_page", &PAGE_SIZE.to_string()),
                        ("app_id", &self.target.config.app_id.to_string()),
                        ("page", &page.to_string()),
                    ],
                    None,
                )
                .await?;
            if let Some(check) = result.check_runs.iter().find(|check| {
                check.name == CHECK_NAME
                    && check.head_sha == commit
                    && check.external_id.as_deref() == Some(external_id)
                    && self.same_app(&check.app)
            }) {
                return positive_id(check.id).map(Some);
            }
            if result.check_runs.len() < PAGE_SIZE {
                return Ok(None);
            }
        }
        Err(ReportError::SearchLimit)
    }

    async fn deployment(
        &self,
        repo: &str,
        job: &ReportJob,
        details: Option<&str>,
        external_id: &str,
    ) -> Result<i64> {
        let (state, description) = match OperationState::try_from(job.state) {
            Ok(OperationState::Running) => ("in_progress", "Spitzli is reconciling the rollout."),
            Ok(OperationState::Succeeded) => ("success", "The Spitzli rollout is ready."),
            Ok(OperationState::Failed) => ("failure", "The Spitzli rollout failed."),
            _ => return Err(ReportError::Response),
        };
        let path = format!("{repo}/deployments");
        let environment = format!("spitzli-{}", self.target.app);
        let known_id = match job.remote_id {
            Some(id) => Some(id),
            None => {
                self.find_deployment(&path, &job.commit, &environment, external_id)
                    .await?
            }
        };
        let id = match known_id {
            Some(id) => id,
            None => {
                let deployment: Deployment = self
                    .request(
                        job.kind,
                        Method::POST,
                        &path,
                        &[],
                        Some(json!({
                            "ref": job.commit, "environment": environment, "auto_merge": false,
                            "required_contexts": [], "payload": {"spitzli_build": external_id},
                            "description": "Spitzli application rollout",
                        })),
                    )
                    .await?;
                if deployment.sha != job.commit || deployment.environment != environment {
                    return Err(ReportError::Response);
                }
                positive_id(deployment.id)?
            }
        };
        let path = format!("{path}/{id}/statuses");
        let environment_url = (state == "success")
            .then_some(self.target.config.environment_url.as_deref())
            .flatten();
        if known_id.is_some() {
            let statuses: Vec<DeploymentStatus> = self
                .request(job.kind, Method::GET, &path, &[("per_page", "1")], None)
                .await?;
            if statuses.first().is_some_and(|latest| {
                latest.state == state
                    && latest.log_url.as_deref().filter(|url| !url.is_empty()) == details
                    && latest
                        .environment_url
                        .as_deref()
                        .filter(|url| !url.is_empty())
                        == environment_url
                    && self.same_app(&latest.performed_via_github_app)
            }) {
                return Ok(id);
            }
        }
        let mut body = json!({"state": state, "description": description, "auto_inactive": false});
        if let Some(details) = details {
            body["log_url"] = json!(details);
        }
        if let Some(url) = environment_url {
            body["environment_url"] = json!(url);
        }
        let _: RemoteId = self
            .request(job.kind, Method::POST, &path, &[], Some(body))
            .await?;
        Ok(id)
    }

    async fn find_deployment(
        &self,
        path: &str,
        commit: &str,
        environment: &str,
        external_id: &str,
    ) -> Result<Option<i64>> {
        for page in 1..=MAX_PAGES {
            let deployments: Vec<Deployment> = self
                .request(
                    ReportKind::Deployment,
                    Method::GET,
                    path,
                    &[
                        ("sha", commit),
                        ("environment", environment),
                        ("per_page", &PAGE_SIZE.to_string()),
                        ("page", &page.to_string()),
                    ],
                    None,
                )
                .await?;
            if let Some(deployment) = deployments.iter().find(|deployment| {
                deployment.sha == commit
                    && deployment.environment == environment
                    && deployment
                        .payload
                        .get("spitzli_build")
                        .and_then(Value::as_str)
                        == Some(external_id)
                    && self.same_app(&deployment.performed_via_github_app)
            }) {
                return positive_id(deployment.id).map(Some);
            }
            if deployments.len() < PAGE_SIZE {
                return Ok(None);
            }
        }
        Err(ReportError::SearchLimit)
    }

    fn same_app(&self, app: &Option<RemoteId>) -> bool {
        app.as_ref().and_then(|app| u64::try_from(app.id).ok()) == Some(self.target.config.app_id)
    }

    async fn request<T: DeserializeOwned>(
        &self,
        kind: ReportKind,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
    ) -> Result<T> {
        let mut url = self.origin.join(path).map_err(|_| ReportError::Response)?;
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query.iter().copied());
        }
        let token = self.tokens[kind as usize]
            .as_ref()
            .ok_or(ReportError::Key)?;
        let mut request = self.client.request(method, url).bearer_auth(&token.value);
        if let Some(body) = body {
            request = request.json(&body);
        }
        send(request).await
    }
}

fn repo_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..")
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn positive_id(id: i64) -> Result<i64> {
    if id > 0 {
        Ok(id)
    } else {
        Err(ReportError::Response)
    }
}

async fn send<T: DeserializeOwned>(request: reqwest::RequestBuilder) -> Result<T> {
    let mut response = request
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2026-03-10")
        .send()
        .await
        .map_err(|_| ReportError::Network)?;
    if !response.status().is_success() {
        if let Some(delay) = rate_limit_delay(response.status(), response.headers()) {
            return Err(ReportError::RateLimited(delay));
        }
        return Err(ReportError::Http(response.status()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ReportError::Network)? {
        if bytes.len() + chunk.len() > MAX_RESPONSE {
            return Err(ReportError::Response);
        }
        bytes.extend(chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| ReportError::Response)
}

fn rate_limit_delay(status: StatusCode, headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    if !matches!(
        status,
        StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS
    ) {
        return None;
    }
    let seconds = |name| headers.get(name)?.to_str().ok()?.parse::<u64>().ok();
    let reset = (seconds("x-ratelimit-remaining") == Some(0))
        .then(|| {
            let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
            Some(seconds("x-ratelimit-reset")?.saturating_sub(now))
        })
        .flatten();
    seconds("retry-after")
        .or(reset)
        .or_else(|| (status == StatusCode::TOO_MANY_REQUESTS).then_some(90))
        .map(|seconds| Duration::from_secs(seconds.clamp(1, 3600)))
}

async fn app_key(path: &Path) -> Result<EncodingKey> {
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|_| ReportError::Key)?;
    let metadata = file.metadata().await.map_err(|_| ReportError::Key)?;
    if !metadata.is_file()
        || metadata.uid() != rustix::process::geteuid().as_raw()
        || metadata.mode() & 0o077 != 0
    {
        return Err(ReportError::Key);
    }
    let mut bytes = Vec::new();
    file.take(MAX_KEY + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| ReportError::Key)?;
    if bytes.len() as u64 > MAX_KEY {
        return Err(ReportError::Key);
    }
    EncodingKey::from_rsa_pem(&bytes).map_err(|_| ReportError::Key)
}

#[cfg(all(test, feature = "fixture"))]
mod tests;
