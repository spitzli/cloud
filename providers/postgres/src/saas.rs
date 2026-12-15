use serde::Serialize;

pub struct Queue(deadpool_postgres::Pool);

#[derive(Serialize)]
pub struct Job {
    pub organization: String,
    pub workspace: String,
    pub project: String,
    pub request_id: String,
    pub attempt: i32,
}

impl Queue {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        Ok(Self(super::runtime_pool(dsn, "spitzli_worker").await?))
    }

    pub async fn due_plan(
        &self,
        runners: &[String],
    ) -> anyhow::Result<Option<(String, serde_json::Value, Vec<u8>)>> {
        let db = self.0.get().await?;
        db.query_opt("SELECT * FROM public.due_saas_plan($1)", &[&runners])
            .await?
            .map(|row| Ok((row.try_get(0)?, row.try_get(1)?, row.try_get(2)?)))
            .transpose()
    }

    pub async fn claim(&self, pin: &str) -> anyhow::Result<Option<Job>> {
        let db = self.0.get().await?;
        let row = db
            .query_opt("SELECT * FROM claim_saas($1)", &[&pin])
            .await?;
        row.map(|row| {
            Ok(Job {
                organization: row.try_get::<_, i64>(0)?.to_string(),
                workspace: row.try_get::<_, i64>(1)?.to_string(),
                project: row.try_get::<_, i64>(2)?.to_string(),
                request_id: row.try_get(3)?,
                attempt: row.try_get(4)?,
            })
        })
        .transpose()
    }

    pub async fn finish(&self, job: &Job, outcome: &str) -> anyhow::Result<()> {
        let db = self.0.get().await?;
        let org = job.organization.parse::<i64>()?;
        let row = db
            .query_one(
                "SELECT finish_saas($1,$2,$3)",
                &[&org, &job.attempt, &outcome],
            )
            .await?;
        anyhow::ensure!(
            row.try_get::<_, bool>(0)?,
            "stale SaaS attempt or ownership changed"
        );
        Ok(())
    }
}
