//! Instance runner protocol v2 (ADR 0009). Claims instance jobs, resolves
//! values in memory and delivers them once through a loopback values endpoint.
//!
//! The worker, not the API server, serves `GET /v2/jobs/<job>/values` and
//! `GET /v2/jobs/<job>/artifact`: the
//! resolved values exist only in this process for the duration of one runner
//! request, the API role never reads job ciphertext, and the listener is
//! loopback-only rather than a route on the reverse-proxied public API.
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context as _, ensure};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use server::domain::offering::{OfferingSpec, secret_aad};
use server::instances::{Keyring, resolve};
use server::storage::instances::SecretSealer;
use sha2::{Digest, Sha256};
use spitzli_postgres::instance_jobs::{ClaimedJob, Finish, InstanceQueue, TokenStatus};
use tracing::Instrument as _;

/// Progress codes a runner may report with 202; others count as a failure.
const RUNNER_PROGRESS: &[&str] = &[
    "accepted",
    "server",
    "network",
    "dns",
    "storage",
    "deploy",
    "health",
    "dns_removal",
    "server_removal",
    "storage_removal",
];

/// A minted token's claim. Values are taken once; the artifact stays
/// available with the same token while the runner request is open.
struct Claim {
    job: i64,
    attempt: i32,
    values: Option<BTreeMap<String, String>>,
}

type Pending = Arc<Mutex<HashMap<[u8; 32], Claim>>>;

#[derive(Clone)]
struct Values {
    queue: Arc<InstanceQueue>,
    pending: Pending,
}

/// Interpret one runner answer. Success needs the echoed generation in
/// `x-spitzli-generation`; deletion also needs every part reported absent.
fn classify(
    delete: bool,
    generation: i64,
    status: u16,
    echoed: Option<&str>,
    report: Option<&str>,
    body: &[u8],
) -> Finish {
    let echo = echoed.and_then(|value| value.parse::<i64>().ok());
    match status {
        202 => serde_json::from_slice::<Value>(body)
            .ok()
            .and_then(|value| value.get("progress")?.as_str().map(str::to_owned))
            .filter(|code| RUNNER_PROGRESS.contains(&code.as_str()))
            .map_or(Finish::Retry, Finish::Progress),
        200 if !delete && echo == Some(generation) => Finish::Ready(generation),
        204 if delete && echo == Some(generation) => report
            .and_then(|value| serde_json::from_str::<Value>(value).ok())
            .filter(|value| {
                *value == json!({"dns": "absent", "server": "absent", "storage": "absent"})
            })
            .map_or(Finish::Retry, |report| Finish::Deleted(generation, report)),
        408 | 409 | 425 | 429 => Finish::Retry,
        400..=499 => Finish::Paused,
        _ => Finish::Retry,
    }
}

/// Largest runner answer body read; the rest is never buffered.
const RUNNER_BODY_LIMIT: usize = 4096;

/// Read at most `limit` bytes of a runner answer while streaming. A larger
/// body ends the read and yields no body, so it classifies as a retry.
async fn capped_body(mut response: reqwest::Response, limit: usize) -> Vec<u8> {
    let mut body = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        if body.len() + chunk.len() > limit {
            return Vec::new();
        }
        body.extend_from_slice(&chunk);
    }
    body
}

fn token_digest(token: &[u8]) -> [u8; 32] {
    Sha256::digest(token).into()
}

/// Job ID and token digest of a values or artifact request.
fn job_token(job: &str, headers: &HeaderMap) -> Result<(i64, [u8; 32]), StatusCode> {
    let job = job
        .parse::<i64>()
        .ok()
        .filter(|id| *id > 0)
        .ok_or(StatusCode::NOT_FOUND)?;
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .and_then(|value| hex::decode(value).ok())
        .filter(|token| token.len() == 32)
        .ok_or(StatusCode::UNAUTHORIZED)?;
    Ok((job, token_digest(&token)))
}

async fn serve_values(
    State(state): State<Values>,
    Path(job): Path<String>,
    headers: HeaderMap,
) -> Response {
    let (job, digest) = match job_token(&job, &headers) {
        Ok(found) => found,
        Err(status) => return status.into_response(),
    };
    let status = match state.queue.consume(job, &digest).await {
        Ok(status) => status,
        Err(error) => {
            tracing::error!(job, error = %error, "instance values token check failed");
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
    };
    let taken = (status == TokenStatus::Ok)
        .then(|| {
            let mut pending = state.pending.lock().ok()?;
            pending
                .get_mut(&digest)
                .filter(|claim| claim.job == job)?
                .values
                .take()
        })
        .flatten();
    match (status, taken) {
        (TokenStatus::Ok, Some(values)) => {
            tracing::info!(job, "instance values delivered");
            (
                [(header::CACHE_CONTROL, "no-store")],
                Json(json!({ "values": values })),
            )
                .into_response()
        }
        (TokenStatus::Invalid, _) => StatusCode::NOT_FOUND.into_response(),
        // Used, or no longer held by this worker after the runner request ended.
        _ => StatusCode::GONE.into_response(),
    }
}

/// The approved plan artifact for the job's claim. The token is checked
/// against the open runner request, not consumed, so a runner can fetch the
/// artifact before or after its values.
async fn serve_artifact(
    State(state): State<Values>,
    Path(job): Path<String>,
    headers: HeaderMap,
) -> Response {
    let (job, digest) = match job_token(&job, &headers) {
        Ok(found) => found,
        Err(status) => return status.into_response(),
    };
    let attempt = state.pending.lock().ok().and_then(|pending| {
        let claim = pending.get(&digest).filter(|claim| claim.job == job)?;
        Some(claim.attempt)
    });
    let Some(attempt) = attempt else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match state.queue.artifact(job, attempt).await {
        Ok(Some(bytes)) => {
            tracing::info!(job, "instance artifact delivered");
            (
                [
                    (header::CACHE_CONTROL, "no-store"),
                    (header::CONTENT_TYPE, "application/octet-stream"),
                ],
                bytes,
            )
                .into_response()
        }
        Ok(None) => StatusCode::GONE.into_response(),
        Err(error) => {
            tracing::error!(job, error = %error, "instance artifact read failed");
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        }
    }
}

struct Worker {
    queue: Arc<InstanceQueue>,
    pending: Pending,
    keyring: Arc<Keyring>,
    client: reqwest::Client,
    runners: BTreeMap<String, crate::saas::Runner>,
    values_origin: String,
}

impl Worker {
    /// Decrypt, generate missing generated values (SaaS-created instances),
    /// then apply deliveries and templates. `None` when the claim was lost.
    async fn resolve(
        &self,
        job: &ClaimedJob,
        spec: &OfferingSpec,
    ) -> anyhow::Result<Option<BTreeMap<String, String>>> {
        let Some((mut values, mut sealed)) = self.queue.entries(job).await? else {
            return Ok(None);
        };
        let missing: Vec<_> = spec
            .generated
            .iter()
            .filter(|generated| !sealed.iter().any(|(field, ..)| *field == generated.id))
            .map(|generated| {
                let plaintext = self.keyring.generate(generated.kind)?;
                let aad = secret_aad(job.instance, &generated.id, job.generation);
                Ok((
                    generated.id.clone(),
                    self.keyring.seal(&aad, plaintext.as_bytes())?,
                ))
            })
            .collect::<anyhow::Result<_>>()?;
        if !missing.is_empty() {
            if !self.queue.store_generated(job, missing).await? {
                return Ok(None);
            }
            let Some(entries) = self.queue.entries(job).await? else {
                return Ok(None);
            };
            (values, sealed) = entries;
        }
        let mut secrets = BTreeMap::new();
        for (field, sealed, revision) in sealed {
            let plaintext = self
                .keyring
                .open(&secret_aad(job.instance, &field, revision), &sealed)?;
            secrets.insert(
                field,
                String::from_utf8(plaintext).context("instance secret is not UTF-8")?,
            );
        }
        // bcrypt is CPU-bound; keep the values listener responsive.
        tokio::task::block_in_place(|| {
            resolve(spec, &job.address, &job.slug, &values, &secrets).map(Some)
        })
    }

    async fn attempt(&self, job: &ClaimedJob) -> anyhow::Result<Finish> {
        let spec: OfferingSpec =
            serde_json::from_value(job.spec.clone()).context("stored offering specification")?;
        let runner = self
            .runners
            .get(&spec.target.runner)
            .context("offering runner is not configured")?;
        let token = crate::identity_plugins::credential(&runner.token_file)?;
        ensure!(
            token.len() >= 32 && token.bytes().all(|b| b.is_ascii_graphic()),
            "invalid instance runner token"
        );
        let target = runner
            .endpoint
            .join(&format!("v2/instances/{}", job.instance))?;
        let mut body = json!({
            "instance": job.instance.to_string(),
            "organization": job.organization.to_string(),
            "offering": job.offering,
            "revision": job.revision,
            "generation": job.generation,
            "slug": job.slug,
            "host": job.address,
            "deploy": {
                "engine": spec.deploy.engine,
                "plan": spec.deploy.plan,
                "sha256": job.artifact_sha256,
            },
            "target": {
                "vm_profile": spec.target.vm_profile,
                "address_domain": spec.target.address_domain,
            },
            "tools": spec.tools,
            // The runner opens database-viewer tunnels only with this flag (ADR 0010).
            "viewer": job.viewer,
            "job": job.job.to_string(),
        });
        let mut digest = None;
        if !job.delete {
            let Some(values) = self.resolve(job, &spec).await? else {
                return Ok(Finish::Retry);
            };
            let mut secret = [0; 32];
            getrandom::fill(&mut secret).map_err(|_| anyhow::anyhow!("CSPRNG unavailable"))?;
            let hash = token_digest(&secret);
            ensure!(
                self.queue.mint(job, &hash).await?,
                "instance job claim lost"
            );
            self.pending
                .lock()
                .map_err(|_| anyhow::anyhow!("values lock poisoned"))?
                .insert(
                    hash,
                    Claim {
                        job: job.job,
                        attempt: job.attempt,
                        values: Some(values),
                    },
                );
            digest = Some(hash);
            body["values_url"] =
                format!("{}/v2/jobs/{}/values", self.values_origin, job.job).into();
            body["values_token"] = hex::encode(secret).into();
        }
        let request = if job.delete {
            self.client.delete(target)
        } else {
            self.client.put(target)
        };
        let result = request
            .bearer_auth(&token)
            .header("x-request-id", &job.request_id)
            .header(
                "idempotency-key",
                format!("{}-{}", job.instance, job.generation),
            )
            .json(&body)
            .send()
            .await;
        let result = match result {
            Ok(response) => {
                let status = response.status().as_u16();
                let header = |name| {
                    response
                        .headers()
                        .get(name)
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned)
                };
                let (echoed, report) = (header("x-spitzli-generation"), header("x-spitzli-report"));
                let body = capped_body(response, RUNNER_BODY_LIMIT).await;
                Ok(classify(
                    job.delete,
                    job.generation,
                    status,
                    echoed.as_deref(),
                    report.as_deref(),
                    &body,
                ))
            }
            Err(error) => {
                tracing::warn!(job = job.job, error = %error.without_url(), "instance runner unreachable");
                Ok(Finish::Retry)
            }
        };
        // Values live only while the runner request is open.
        if let Some(digest) = digest
            && let Ok(mut pending) = self.pending.lock()
        {
            pending.remove(&digest);
        }
        result
    }

    async fn step(&self, runners: &[String]) -> anyhow::Result<bool> {
        let Some(job) = self.queue.claim(runners).await? else {
            return Ok(false);
        };
        let span = tracing::info_span!(
            "instance_job",
            request_id = job.request_id,
            instance = job.instance,
            organization = job.organization,
            job = job.job,
            generation = job.generation,
            attempt = job.attempt,
            kind = if job.delete { "delete" } else { "apply" },
        );
        async {
            let outcome = self.attempt(&job).await.unwrap_or_else(|error| {
                tracing::error!(error = %error, "instance job attempt failed");
                Finish::Retry
            });
            let recorded = self.queue.finish(&job, &outcome).await?;
            let (result, progress) = match &outcome {
                Finish::Progress(code) => ("progress", code.as_str()),
                Finish::Ready(_) => ("ready", ""),
                Finish::Deleted(..) => ("deleted", ""),
                Finish::Retry => ("retry", ""),
                Finish::Paused => ("paused", ""),
            };
            if recorded {
                tracing::info!(result, progress, "instance job attempt");
            } else {
                tracing::warn!(
                    result,
                    "instance job attempt was stale or its lease expired"
                );
            }
            Ok(true)
        }
        .instrument(span)
        .await
    }
}

pub async fn run(config: crate::config::Config, once: bool) -> anyhow::Result<()> {
    ensure!(
        !config.saas_runners.is_empty(),
        "configure saas_runners for instance jobs"
    );
    let keyring = config
        .instance_keyring()?
        .context("configure instance_secrets for instance jobs")?;
    let runners: Vec<String> = config.saas_runners.keys().cloned().collect();
    let queue = Arc::new(InstanceQueue::open(&std::env::var("CLOUD_WORKER_DSN")?).await?);
    let pending = Pending::default();
    let listener = tokio::net::TcpListener::bind(crate::local_address(
        "CLOUD_INSTANCE_VALUES_LISTEN",
        "127.0.0.1:0",
    )?)
    .await?;
    let values_origin = format!("http://{}", listener.local_addr()?);
    let app = Router::new()
        .route("/v2/jobs/{job}/values", get(serve_values))
        .route("/v2/jobs/{job}/artifact", get(serve_artifact))
        .with_state(Values {
            queue: queue.clone(),
            pending: pending.clone(),
        });
    let values = tokio::spawn(async move { axum::serve(listener, app).await });
    let worker = Worker {
        queue,
        pending,
        keyring,
        client: reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()?,
        runners: config.saas_runners,
        values_origin,
    };
    let shutdown = crate::process_shutdown()?;
    tokio::pin!(shutdown);
    let outcome = loop {
        let busy = match worker.step(&runners).await {
            Ok(busy) => busy,
            Err(error) => break Err(error),
        };
        if once {
            break Ok(());
        }
        if !busy {
            tokio::select! {
                _ = &mut shutdown => break Ok(()),
                _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            }
        }
    };
    values.abort();
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    const ABSENT: &str = r#"{"dns":"absent","server":"absent","storage":"absent"}"#;

    #[tokio::test]
    async fn runner_answers_are_read_with_a_hard_cap() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        // An endless chunked body: an uncapped reader would never finish.
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 1024];
            let _ = socket.read(&mut request).await;
            let head = "HTTP/1.1 202 Accepted\r\ntransfer-encoding: chunked\r\n\r\n";
            socket.write_all(head.as_bytes()).await.unwrap();
            let chunk = format!("400\r\n{}\r\n", "x".repeat(1024));
            while socket.write_all(chunk.as_bytes()).await.is_ok() {}
        });
        let response = reqwest::get(format!("http://{address}/")).await.unwrap();
        let body = tokio::time::timeout(Duration::from_secs(5), capped_body(response, 4096))
            .await
            .expect("the capped read ends");
        assert!(body.is_empty());
        assert_eq!(
            classify(false, 1, 202, None, None, &body),
            Finish::Retry,
            "an oversized answer is no progress"
        );
    }

    #[test]
    fn apply_needs_the_echoed_generation() {
        assert_eq!(
            classify(false, 3, 200, Some("3"), None, b""),
            Finish::Ready(3)
        );
        assert_eq!(classify(false, 3, 200, Some("2"), None, b""), Finish::Retry);
        assert_eq!(classify(false, 3, 200, None, None, b""), Finish::Retry);
        assert_eq!(classify(false, 3, 204, Some("3"), None, b""), Finish::Retry);
    }

    #[test]
    fn progress_is_limited_to_the_allow_list() {
        assert_eq!(
            classify(false, 1, 202, None, None, br#"{"progress":"server"}"#),
            Finish::Progress("server".into())
        );
        for body in [&br#"{"progress":"ready"}"#[..], b"{}", b"not json"] {
            assert_eq!(classify(false, 1, 202, None, None, body), Finish::Retry);
        }
    }

    #[test]
    fn refusals_pause_and_transient_errors_retry() {
        for status in [400, 401, 403, 404, 422] {
            assert_eq!(classify(false, 1, status, None, None, b""), Finish::Paused);
        }
        for status in [408, 409, 425, 429, 500, 502, 503, 301] {
            assert_eq!(classify(false, 1, status, None, None, b""), Finish::Retry);
        }
    }

    #[test]
    fn deletion_needs_echo_and_every_part_absent() {
        assert_eq!(
            classify(true, 4, 204, Some("4"), Some(ABSENT), b""),
            Finish::Deleted(4, serde_json::from_str(ABSENT).unwrap())
        );
        let unclear = r#"{"dns":"absent","server":"absent","storage":"unknown"}"#;
        assert_eq!(
            classify(true, 4, 204, Some("4"), Some(unclear), b""),
            Finish::Retry
        );
        assert_eq!(classify(true, 4, 204, Some("4"), None, b""), Finish::Retry);
        assert_eq!(
            classify(true, 4, 204, Some("3"), Some(ABSENT), b""),
            Finish::Retry
        );
        assert_eq!(
            classify(true, 4, 200, Some("4"), Some(ABSENT), b""),
            Finish::Retry
        );
        assert_eq!(
            classify(true, 4, 202, None, None, br#"{"progress":"dns_removal"}"#),
            Finish::Progress("dns_removal".into())
        );
        assert_eq!(classify(true, 4, 403, None, None, b""), Finish::Paused);
    }
}
