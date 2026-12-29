use std::fmt::Write as _;

use super::{migrations, open_pool};

pub async fn snapshot(dsn: &str) -> anyhow::Result<String> {
    let pool = open_pool(dsn)?;
    let db = pool.get().await?;
    migrations::verify(&**db).await?;
    let rows = db
        .query(
            "SELECT * FROM public.cloud_queue_metrics() ORDER BY queue",
            &[],
        )
        .await?;
    let mut output = String::new();
    for (field, help) in [
        (
            "waiting",
            "Outstanding queue records, including delayed plugin events.",
        ),
        ("leased", "Records with an active lease."),
        (
            "failed",
            "Retained failures, rejected deliveries or paused installations.",
        ),
        (
            "retried",
            "Retained records with evidence of multiple attempts.",
        ),
        (
            "unknown",
            "Unconfirmed provisioning or mail delivery outcomes.",
        ),
    ] {
        writeln!(output, "# HELP spitzli_queue_{field} {help}")?;
        writeln!(output, "# TYPE spitzli_queue_{field} gauge")?;
        for row in &rows {
            let queue: &str = row.try_get("queue")?;
            let value: i64 = row.try_get(field)?;
            writeln!(output, "spitzli_queue_{field}{{queue=\"{queue}\"}} {value}")?;
        }
    }
    writeln!(
        output,
        "# HELP spitzli_queue_oldest_waiting_seconds Age of oldest waiting work from admission or due time."
    )?;
    writeln!(output, "# TYPE spitzli_queue_oldest_waiting_seconds gauge")?;
    for row in &rows {
        let queue: &str = row.try_get("queue")?;
        let seconds: f64 = row.try_get("oldest_waiting_seconds")?;
        writeln!(
            output,
            "spitzli_queue_oldest_waiting_seconds{{queue=\"{queue}\"}} {seconds}"
        )?;
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires a disposable PostgreSQL sandbox"]
    async fn expired_worker_claims_return_to_waiting_metrics() -> anyhow::Result<()> {
        let admin = open_pool(&std::env::var("CLOUD_ADMIN_DSN")?)?;
        let mut connection = admin.get().await?;
        let tx = connection
            .build_transaction()
            .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
            .start()
            .await?;
        let counts = "SELECT queue,waiting,leased,retried,oldest_waiting_seconds FROM public.cloud_queue_metrics()
                          WHERE queue IN ('build','provisioning') ORDER BY queue";
        let before = tx.query(counts, &[]).await?;
        let [organization, project, actor, app, operation, build] =
            crate::snowflake::Ids::new(&std::env::var("CLOUD_ADMIN_DSN")?)?
                .reserve()
                .await?;
        tx.execute("INSERT INTO workspaces (id) VALUES ($1)", &[&organization])
            .await?;
        tx.execute(
            "INSERT INTO projects (id,workspace,quota) VALUES ($1,$2,8)",
            &[&project, &organization],
        )
        .await?;
        tx.execute(
            "INSERT INTO principals (id,kind) VALUES ($1,'service')",
            &[&actor],
        )
        .await?;
        let image = format!("localhost:5000/metrics@sha256:{}", "a".repeat(64));
        tx.execute(
            "INSERT INTO apps (project,id,name,image,replicas,generation,state,provider)
             VALUES ($1,$2,'metrics-fixture',$3,1,1,1,'metrics-fixture')",
            &[&project, &app, &image],
        )
        .await?;
        tx.execute(
            "INSERT INTO operations (project,id,app,actor,action,generation,state,attempts,lease_until,enqueued_at)
             VALUES ($1,$2,$3,$4,'apps.create',1,2,2,now()-interval '10 seconds',now()-interval '90 seconds')",
            &[&project,&operation,&app,&actor],
        ).await?;
        tx.execute(
            "INSERT INTO app_builds (project,id,app,actor,key,expected_generation,commit_hash,source_sha256,state,attempts,lease_until,enqueued_at)
             VALUES ($1,$2,$3,$4,'metrics-fixture',1,repeat('a',40),repeat('a',64),2,2,now()-interval '10 seconds',now()-interval '90 seconds')",
            &[&project,&build,&app,&actor],
        ).await?;
        let after = tx.query(counts, &[]).await?;
        assert_eq!(before.len(), 2);
        assert_eq!(after.len(), before.len());
        for (old, new) in before.iter().zip(&after) {
            assert_eq!(
                new.get::<_, i64>("waiting"),
                old.get::<_, i64>("waiting") + 1
            );
            assert!(new.get::<_, f64>("oldest_waiting_seconds") >= 90.0);
            assert_eq!(new.get::<_, i64>("leased"), old.get::<_, i64>("leased"));
            assert_eq!(
                new.get::<_, i64>("retried"),
                old.get::<_, i64>("retried") + 1
            );
        }
        tx.rollback().await?;

        let api = open_pool(&std::env::var("CLOUD_DSN")?)?;
        let api = api.get().await?;
        let err = api.query(counts, &[]).await.unwrap_err();
        assert_eq!(
            err.code(),
            Some(&tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE)
        );
        Ok(())
    }
}
