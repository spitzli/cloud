//! Durable project-scoped work inside one plugin installation's private PostgreSQL database.
//! Apply [SCHEMA] once with a migration role. Give only this installation's runtime SELECT,
//! INSERT and UPDATE on the table. Use separate database credentials for each installation.
//! Core's event dispatcher and queue-consumer database credentials belong solely to Core.
//!
//! After authenticating Core's private EventConsumer RPC, call [accept_event] and return
//! Acknowledged only after success. Workers [claim] one job, commit their effect using
//! (project, id) for idempotency, then [finish]. A crash may redeliver the job. A claim
//! lasts 30 seconds. Core operations initiated by workers need their own current grants.
//! Terminal records retain the original digest for deduplication and the request ID for audit.

use anyhow::{Context, ensure};
use prost::Message as _;
use tokio_postgres::Client;
use wire::{
    plugin_control::ReleaseRef,
    plugin_events::{AppProvisioned, DeliverEventRequest, scope::Target},
};

pub const SCHEMA: &str = include_str!("jobs/schema.sql");

pub struct Job<'a> {
    pub project: i64,
    pub id: &'a str,
    pub kind: &'a str,
    pub request_id: &'a str,
    pub payload: &'a [u8],
}

/// Returns true for a new job, false for a retry with identical kind and payload.
/// The original request ID survives a client retry with a new correlation ID.
pub async fn enqueue(db: &mut Client, job: Job<'_>) -> anyhow::Result<bool> {
    ensure!(
        !job.id.starts_with("event:"),
        "reserved plugin job ID prefix"
    );
    persist(db, job).await
}

async fn persist(db: &mut Client, job: Job<'_>) -> anyhow::Result<bool> {
    ensure!(
        job.project > 0
            && (1..=128).contains(&job.id.len())
            && (1..=128).contains(&job.kind.len())
            && (1..=128).contains(&job.request_id.len())
            && job.payload.len() <= 256 * 1024,
        "invalid plugin job"
    );
    let tx = db.transaction().await?;
    tx.batch_execute("SET LOCAL synchronous_commit = on")
        .await?;
    let inserted = tx
        .execute(
            "INSERT INTO public.spitzli_plugin_jobs(project,job_id,kind,request_id,payload,digest)
         VALUES ($1,$2,$3,$4,$5,sha256($5)) ON CONFLICT (project,job_id) DO NOTHING",
            &[
                &job.project,
                &job.id,
                &job.kind,
                &job.request_id,
                &job.payload,
            ],
        )
        .await?
        == 1;
    if !inserted {
        let identical: bool = tx
            .query_one(
                "SELECT kind=$3 AND digest=sha256($4) FROM public.spitzli_plugin_jobs
             WHERE project=$1 AND job_id=$2",
                &[&job.project, &job.id, &job.kind, &job.payload],
            )
            .await?
            .try_get(0)?;
        ensure!(identical, "conflicting reuse of plugin job ID");
    }
    tx.commit().await?;
    tracing::info!(
        project = job.project,
        job_id = job.id,
        request_id = job.request_id,
        inserted,
        "plugin job accepted"
    );
    Ok(inserted)
}

/// The caller authenticates the dispatcher credential and supplies its *configured*
/// installation and release. Only the project-scoped AppProvisioned event is supported.
/// Deduplication excludes the mutable delivery attempt. Reserve the `event:` job ID
/// prefix for Core deliveries.
pub async fn accept_event(
    db: &mut Client,
    installation: &str,
    release: &ReleaseRef,
    delivery: &DeliverEventRequest,
) -> anyhow::Result<bool> {
    ensure!(
        !installation.is_empty()
            && release.manifest_sha256.len() == 32
            && delivery.installation_id == installation
            && delivery.release.as_ref() == Some(release),
        "unexpected plugin event recipient"
    );
    let event = delivery.event.as_ref().context("missing plugin event")?;
    let Some(Target::ProjectId(project)) =
        event.scope.as_ref().and_then(|scope| scope.target.as_ref())
    else {
        anyhow::bail!("expected project-scoped plugin event")
    };
    let project = wire::id::parse(project).context("invalid plugin event project")?;
    let kind = "spitzli.plugin.events.v1.AppProvisioned";
    let payload = event
        .payload
        .as_ref()
        .context("missing plugin event payload")?;
    ensure!(
        payload.type_url == "type.googleapis.com/spitzli.plugin.events.v1.AppProvisioned",
        "unsupported plugin event type"
    );
    ensure!(
        !delivery.delivery_id.is_empty()
            && delivery.delivery_id.len() <= 122
            && event.encoded_len() <= 256 * 1024,
        "invalid plugin event"
    );
    let provisioned = AppProvisioned::decode(payload.value.as_slice())?;
    ensure!(
        wire::id::parse(&provisioned.app_id).is_some()
            && wire::id::parse(&event.event_id).is_some()
            && event.event_id == provisioned.operation_id,
        "invalid app provisioned event"
    );
    let request_id = &event
        .context
        .as_ref()
        .context("missing plugin event context")?
        .request_id;
    persist(
        db,
        Job {
            project,
            id: &format!("event:{}", delivery.delivery_id),
            kind,
            request_id,
            payload: &event.encode_to_vec(),
        },
    )
    .await
}

pub struct Claim {
    project: i64,
    id: String,
    attempt: i32,
    pub kind: String,
    pub request_id: String,
    pub payload: Vec<u8>,
}

impl Claim {
    pub fn project(&self) -> i64 {
        self.project
    }
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn attempt(&self) -> i32 {
        self.attempt
    }
}

pub async fn claim(db: &Client) -> anyhow::Result<Option<Claim>> {
    // Reap a worker that crashed while holding the final attempt.
    db.execute(
        "UPDATE public.spitzli_plugin_jobs SET state='failed',payload=NULL,leased=false
         WHERE (project,job_id) IN (
            SELECT project,job_id FROM public.spitzli_plugin_jobs WHERE state='pending'
            AND attempt=8 AND due_at <= clock_timestamp()
            ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED)",
        &[],
    )
    .await?;
    let row = db
        .query_opt(
            "WITH next AS (SELECT project,job_id FROM public.spitzli_plugin_jobs
           WHERE state='pending' AND attempt<8 AND due_at<=clock_timestamp()
           ORDER BY due_at,project,job_id LIMIT 1 FOR UPDATE SKIP LOCKED)
         UPDATE public.spitzli_plugin_jobs j SET attempt=j.attempt+1,leased=true,
           due_at=clock_timestamp()+interval '30 seconds'
         FROM next WHERE j.project=next.project AND j.job_id=next.job_id
         RETURNING j.project,j.job_id,j.kind,j.request_id,j.payload,j.attempt",
            &[],
        )
        .await?;
    row.map(|r| {
        Ok(Claim {
            project: r.try_get(0)?,
            id: r.try_get(1)?,
            kind: r.try_get(2)?,
            request_id: r.try_get(3)?,
            payload: r.try_get(4)?,
            attempt: r.try_get(5)?,
        })
    })
    .transpose()
}

pub enum Outcome {
    Completed,
    Retry,
    Failed,
}

/// Returns false when the worker lost the lease or already released it.
pub async fn finish(db: &Client, claim: &Claim, outcome: Outcome) -> anyhow::Result<bool> {
    let state = match outcome {
        Outcome::Completed => "completed",
        Outcome::Retry if claim.attempt < 8 => "pending",
        Outcome::Retry | Outcome::Failed => "failed",
    };
    let changed = db
        .execute(
            "UPDATE public.spitzli_plugin_jobs SET state=$4,
         payload=CASE WHEN $4='pending' THEN payload ELSE NULL END,
         due_at=clock_timestamp()+make_interval(secs=>$5), leased=false
         WHERE project=$1 AND job_id=$2 AND attempt=$3 AND state='pending'
         AND leased AND due_at>clock_timestamp()",
            &[
                &claim.project,
                &claim.id,
                &claim.attempt,
                &state,
                &f64::from(1u32 << claim.attempt),
            ],
        )
        .await?;
    let recorded = changed == 1;
    tracing::info!(project=claim.project, job_id=%claim.id, request_id=%claim.request_id,
        attempt=claim.attempt, state, recorded, "plugin job outcome");
    Ok(recorded)
}

#[cfg(test)]
mod tests;
