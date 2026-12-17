//! Instance job queue for the runner protocol v2 worker (migration 0063).
//! Runs as `spitzli_worker`; reads ciphertext only for a held claim.
use serde_json::{Map, Value};
use spitzli_storage::instances::Sealed;

pub struct InstanceQueue(deadpool_postgres::Pool);

pub struct ClaimedJob {
    pub job: i64,
    pub delete: bool,
    pub instance: i64,
    pub organization: i64,
    pub offering: String,
    pub revision: i32,
    pub generation: i64,
    pub slug: String,
    pub address: String,
    pub spec: Value,
    pub artifact_sha256: Option<String>,
    pub attempt: i32,
    pub request_id: String,
    /// The offering may open database-viewer tunnels (ADR 0010): not SaaS
    /// mode, the tool in the revision.
    pub viewer: bool,
}

/// Worker verdict for one attempt; the database applies the state machine.
#[derive(Debug, PartialEq, Eq)]
pub enum Finish {
    Progress(String),
    /// Echoed generation.
    Ready(i64),
    /// Echoed generation and the report of absent parts.
    Deleted(i64, Value),
    Retry,
    Paused,
}

#[derive(Debug, PartialEq, Eq)]
pub enum TokenStatus {
    Ok,
    Consumed,
    Invalid,
}

impl InstanceQueue {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        Ok(Self(super::runtime_pool(dsn, "spitzli_worker").await?))
    }

    pub async fn claim(&self, runners: &[String]) -> anyhow::Result<Option<ClaimedJob>> {
        let db = self.0.get().await?;
        let row = db
            .query_opt("SELECT * FROM public.claim_instance_job($1)", &[&runners])
            .await?;
        row.map(|row| {
            Ok(ClaimedJob {
                job: row.try_get(0)?,
                delete: row.try_get::<_, &str>(1)? == "delete",
                instance: row.try_get(2)?,
                organization: row.try_get(3)?,
                offering: row.try_get(4)?,
                revision: row.try_get(5)?,
                generation: row.try_get(6)?,
                slug: row.try_get(7)?,
                address: row.try_get(8)?,
                spec: row.try_get(9)?,
                artifact_sha256: row.try_get(10)?,
                attempt: row.try_get(11)?,
                request_id: row.try_get(12)?,
                viewer: row.try_get(13)?,
            })
        })
        .transpose()
    }

    /// Non-secret values and `(field, sealed, revision)`; `None` once the claim
    /// is lost or a newer generation fenced it. Both reads share one
    /// REPEATABLE READ snapshot, so they belong to the same generation.
    pub async fn entries(
        &self,
        job: &ClaimedJob,
    ) -> anyhow::Result<Option<(Map<String, Value>, Vec<(String, Sealed, i64)>)>> {
        let mut db = self.0.get().await?;
        let db = db
            .build_transaction()
            .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
            .read_only(true)
            .start()
            .await?;
        let values: Option<Value> = db
            .query_one(
                "SELECT public.instance_job_entries($1,$2)",
                &[&job.job, &job.attempt],
            )
            .await?
            .try_get(0)?;
        let Some(Value::Object(values)) = values else {
            return Ok(None);
        };
        let secrets = db
            .query(
                "SELECT field,key_id,nonce,ciphertext,revision FROM public.instance_job_secrets($1,$2)",
                &[&job.job, &job.attempt],
            )
            .await?
            .iter()
            .map(|row| {
                Ok((
                    row.try_get(0)?,
                    Sealed {
                        key_id: row.try_get(1)?,
                        nonce: row.try_get(2)?,
                        ciphertext: row.try_get(3)?,
                    },
                    row.try_get(4)?,
                ))
            })
            .collect::<anyhow::Result<_>>()?;
        db.commit().await?;
        Ok(Some((values, secrets)))
    }

    pub async fn store_generated(
        &self,
        job: &ClaimedJob,
        sealed: Vec<(String, Sealed)>,
    ) -> anyhow::Result<bool> {
        let (fields, sealed): (Vec<_>, Vec<_>) = sealed.into_iter().unzip();
        let (key_ids, nonces, ciphertexts) = sealed.into_iter().fold(
            (Vec::new(), Vec::new(), Vec::new()),
            |(mut k, mut n, mut c), s| {
                k.push(s.key_id);
                n.push(s.nonce);
                c.push(s.ciphertext);
                (k, n, c)
            },
        );
        let db = self.0.get().await?;
        Ok(db
            .query_one(
                "SELECT public.store_instance_generated($1,$2,$3,$4,$5,$6)",
                &[
                    &job.job,
                    &job.attempt,
                    &fields,
                    &key_ids,
                    &nonces,
                    &ciphertexts,
                ],
            )
            .await?
            .try_get(0)?)
    }

    pub async fn mint(&self, job: &ClaimedJob, digest: &[u8; 32]) -> anyhow::Result<bool> {
        let db = self.0.get().await?;
        Ok(db
            .query_one(
                "SELECT public.mint_instance_job_token($1,$2,$3)",
                &[&job.job, &job.attempt, &digest.as_slice()],
            )
            .await?
            .try_get(0)?)
    }

    /// Approved artifact of an apply job; `None` once the claim is lost.
    pub async fn artifact(&self, job: i64, attempt: i32) -> anyhow::Result<Option<Vec<u8>>> {
        let db = self.0.get().await?;
        Ok(db
            .query_one(
                "SELECT public.instance_job_artifact($1,$2)",
                &[&job, &attempt],
            )
            .await?
            .try_get(0)?)
    }

    pub async fn consume(&self, job: i64, digest: &[u8; 32]) -> anyhow::Result<TokenStatus> {
        let db = self.0.get().await?;
        let row = db
            .query_one(
                "SELECT public.consume_instance_job_token($1,$2)",
                &[&job, &digest.as_slice()],
            )
            .await?;
        Ok(match row.try_get::<_, &str>(0)? {
            "ok" => TokenStatus::Ok,
            "consumed" => TokenStatus::Consumed,
            _ => TokenStatus::Invalid,
        })
    }

    /// `false` when the attempt is stale or its lease expired.
    pub async fn finish(&self, job: &ClaimedJob, outcome: &Finish) -> anyhow::Result<bool> {
        let (result, progress, echoed, report) = match outcome {
            Finish::Progress(code) => ("progress", Some(code.as_str()), None, None),
            Finish::Ready(echoed) => ("ready", None, Some(*echoed), None),
            Finish::Deleted(echoed, report) => ("deleted", None, Some(*echoed), Some(report)),
            Finish::Retry => ("retry", None, None, None),
            Finish::Paused => ("paused", None, None, None),
        };
        let db = self.0.get().await?;
        Ok(db
            .query_one(
                "SELECT public.finish_instance_job($1,$2,$3,$4,$5,$6)",
                &[&job.job, &job.attempt, &result, &progress, &echoed, &report],
            )
            .await?
            .try_get(0)?)
    }
}
