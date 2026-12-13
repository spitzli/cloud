use deadpool_postgres::Pool;
use spitzli_storage::installation_config::SmtpProfile;

pub struct Queue(Pool);

pub struct Submission<'a> {
    pub id: &'a str,
    pub caller: &'a str,
    pub key: &'a str,
    pub fingerprint: &'a [u8],
    pub key_id: &'a str,
    pub payload: &'a [u8],
    pub rate: i64,
}

pub enum Admission {
    Accepted(String),
    Conflict,
    Busy,
}

pub struct Job {
    pub id: String,
    pub caller: String,
    pub key_id: String,
    pub payload: Vec<u8>,
    pub attempts: i32,
}

pub enum Outcome {
    Accepted,
    Failed,
    Unknown,
    Retry,
}

impl Queue {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        Ok(Self(super::runtime_pool(dsn, "spitzli_mail").await?))
    }

    pub async fn profile(&self) -> anyhow::Result<Option<SmtpProfile>> {
        let db = self.0.get().await?;
        Ok(super::installation_config::read(&**db).await?.typed()?.smtp)
    }

    pub async fn admit(&self, submission: Submission<'_>) -> anyhow::Result<Admission> {
        let Submission {
            id,
            caller,
            key,
            fingerprint,
            key_id,
            payload,
            rate,
        } = submission;
        let mut db = self.0.get().await?;
        let tx = db.transaction().await?;
        tx.query_one("SELECT pg_advisory_xact_lock(3940505288)", &[])
            .await?;
        if let Some(row) = tx
            .query_opt(
                "SELECT id,fingerprint FROM mail_delivery WHERE caller=$1 AND idempotency_key=$2",
                &[&caller, &key],
            )
            .await?
        {
            let known: Vec<u8> = row.get(1);
            return Ok(if known == fingerprint {
                Admission::Accepted(row.get(0))
            } else {
                Admission::Conflict
            });
        }
        let count: i64 = tx.query_one("SELECT count(*) FROM mail_delivery WHERE caller=$1 AND added_at > clock_timestamp()-interval '1 minute'", &[&caller]).await?.get(0);
        let waiting = tx.query_one(
            "SELECT count(*), count(*) FILTER (WHERE caller=$1) FROM mail_delivery WHERE state IN ('queued','sending')",
            &[&caller],
        ).await?;
        let global_pending: i64 = waiting.get(0);
        let caller_pending: i64 = waiting.get(1);
        if count >= rate || caller_pending >= 128 || global_pending >= 1024 {
            return Ok(Admission::Busy);
        }
        tx.execute("INSERT INTO mail_delivery (id,caller,idempotency_key,fingerprint,key_id,payload) VALUES ($1,$2,$3,$4,$5,$6)",
            &[&id,&caller,&key,&fingerprint,&key_id,&payload]).await?;
        tx.commit().await?;
        Ok(Admission::Accepted(id.to_owned()))
    }

    pub async fn claim(&self) -> anyhow::Result<Option<Job>> {
        let db = self.0.get().await?;
        db.execute("UPDATE mail_delivery SET state='unknown', payload=NULL,lease_until=NULL WHERE state='sending' AND lease_until<=clock_timestamp()", &[]).await?;
        db.execute("UPDATE mail_delivery SET state='failed',payload=NULL WHERE state='queued' AND added_at < clock_timestamp()-interval '30 minutes'", &[]).await?;
        db.execute("DELETE FROM mail_delivery WHERE state IN ('accepted','failed','unknown') AND added_at<clock_timestamp()-interval '24 hours'", &[]).await?;
        let found=db.query_opt("WITH next AS (SELECT id FROM mail_delivery WHERE state='queued' AND due_at<=clock_timestamp() ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
            UPDATE mail_delivery m SET state='sending',lease_until=clock_timestamp()+interval '30 seconds',attempts=m.attempts+1
            FROM next WHERE m.id=next.id RETURNING m.id,m.caller,m.key_id,m.payload,m.attempts", &[]).await?;
        Ok(found.map(|row| Job {
            id: row.get(0),
            caller: row.get(1),
            key_id: row.get(2),
            payload: row.get(3),
            attempts: row.get(4),
        }))
    }

    pub async fn finish(&self, job: &Job, outcome: Outcome) -> anyhow::Result<bool> {
        let state = match outcome {
            Outcome::Accepted => "accepted",
            Outcome::Failed => "failed",
            Outcome::Unknown => "unknown",
            Outcome::Retry if job.attempts < 5 => "queued",
            Outcome::Retry => "failed",
        };
        let delay = 5 * (1_i32 << job.attempts.clamp(1, 5));
        let db = self.0.get().await?;
        let written = db
            .execute(
                "UPDATE mail_delivery SET state=$3,lease_until=NULL,
            payload=CASE WHEN $3='queued' THEN payload ELSE NULL END,
            due_at=clock_timestamp()+make_interval(secs => $4::int)
            WHERE id=$1 AND attempts=$2 AND state='sending' AND lease_until>clock_timestamp()",
                &[&job.id, &job.attempts, &state, &delay],
            )
            .await?;
        Ok(written == 1)
    }

    pub async fn status(&self, caller: &str, id: &str) -> anyhow::Result<Option<String>> {
        let db = self.0.get().await?;
        Ok(db
            .query_opt(
                "SELECT state FROM mail_delivery WHERE caller=$1 AND id=$2",
                &[&caller, &id],
            )
            .await?
            .map(|row| row.get(0)))
    }
}
