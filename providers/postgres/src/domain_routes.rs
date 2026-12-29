use crate::pool_error;
use crate::sql_error;
use deadpool_postgres::Pool;
pub(super) use spitzli_storage::domain_routes::*;
use wire::hosting::{DomainRoute, DomainRouteState};

use super::{nonnegative, runtime_pool};
use crate::domain::Result;

pub struct PostgresDomainRoutes {
    pool: Pool,
}

impl PostgresDomainRoutes {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        Ok(Self {
            pool: runtime_pool(dsn, "spitzli_worker").await?,
        })
    }
}

#[async_trait::async_trait]
impl DomainRouteStore for PostgresDomainRoutes {
    async fn claim(&self, instance: &str) -> Result<Option<RouteWork>> {
        let db = self.pool.get().await.map_err(pool_error)?;
        let row = db.query_opt(
            "WITH next AS (
                SELECT d.id,d.route_state='active' AS active,a.generation,
                       (a.state=2 AND a.generation=a.observed_generation AND a.http_port IS NOT NULL) AS publishable,
                       a.http_port IS NULL AND d.route_state IN ('preparing','active') AS disable_http
                FROM app_domains d
                JOIN apps a ON (a.project,a.id)=(d.project,d.app)
                WHERE a.provider=$1 AND d.verified AND d.route_due<=now()
                  AND (d.route_lease IS NULL OR d.route_lease<=now())
                  AND (d.route_state IN ('preparing','active','retiring','pausing')
                       OR (d.route_state='pending' AND a.state=2 AND a.generation=a.observed_generation AND a.http_port IS NOT NULL))
                ORDER BY d.route_due,d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED
             )
             UPDATE app_domains d SET route_attempts=route_attempts+1,
                 route_state=CASE WHEN next.disable_http THEN 'pausing'
                     WHEN d.route_state='pending' THEN 'preparing' ELSE d.route_state END,
                 route_pause_reason=CASE WHEN next.disable_http THEN 'http_disabled' ELSE d.route_pause_reason END,
                 route_lease=clock_timestamp()+interval '20 seconds'
             FROM next WHERE d.id=next.id
             RETURNING d.id,d.project,d.app,d.hostname,d.challenge,d.route_state,d.route_attempts,
                 next.generation,next.active,next.publishable,d.route_pause_reason",
            &[&instance],
        ).await.map_err(sql_error)?;
        row.map(|row| {
            let assignment: i64 = row.try_get("id").map_err(sql_error)?;
            let project: i64 = row.try_get("project").map_err(sql_error)?;
            let app: i64 = row.try_get("app").map_err(sql_error)?;
            let challenge: Option<String> = row.try_get("challenge").map_err(sql_error)?;
            Ok(RouteWork {
                intent: DomainRoute {
                    assignment: assignment.to_string(),
                    project: project.to_string(),
                    resource: app.to_string(),
                    hostname: row.try_get("hostname").map_err(sql_error)?,
                    expected_generation: nonnegative(
                        row.try_get::<_, i64>("generation").map_err(sql_error)?,
                    )?,
                    custom: challenge.is_some(),
                    withdraw: matches!(
                        row.try_get::<_, &str>("route_state").map_err(sql_error)?,
                        "retiring" | "pausing"
                    ),
                    request_id: String::new(),
                },
                challenge,
                publishable: row.try_get("publishable").map_err(sql_error)?,
                assignment,
                project,
                attempt: row.try_get("route_attempts").map_err(sql_error)?,
                active: row.try_get("active").map_err(sql_error)?,
                pause_reason: row.try_get("route_pause_reason").map_err(sql_error)?,
            })
        })
        .transpose()
    }

    async fn pause_unverified(&self, work: &RouteWork) -> Result<()> {
        self.pool.get().await.map_err(pool_error)?.execute(
            "UPDATE app_domains SET route_state=CASE WHEN route_state='retiring' THEN 'retiring' ELSE 'pausing' END,
                route_pause_reason=CASE WHEN route_state='retiring' THEN route_pause_reason ELSE 'dns_missing' END,
                route_lease=NULL,route_due=clock_timestamp()
             WHERE id=$1 AND route_attempts=$2 AND route_lease>clock_timestamp()",
            &[&work.assignment,&work.attempt],
        ).await.map_err(sql_error)?;
        Ok(())
    }

    async fn finish(
        &self,
        work: &RouteWork,
        observed: DomainRouteState,
        request: &str,
    ) -> Result<()> {
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        let audit = match observed {
            DomainRouteState::Retired if work.intent.withdraw => {
                let changed = tx
                    .execute(
                        "DELETE FROM app_domains WHERE id=$1 AND route_attempts=$2
                     AND route_state='retiring' AND route_lease>clock_timestamp()",
                        &[&work.assignment, &work.attempt],
                    )
                    .await
                    .map_err(sql_error)?;
                if changed == 1 {
                    Some("retired")
                } else {
                    let paused = tx.execute(
                        "UPDATE app_domains SET route_state='paused',route_lease=NULL
                         WHERE id=$1 AND route_attempts=$2 AND route_state='pausing' AND route_lease>clock_timestamp()",
                        &[&work.assignment,&work.attempt],
                    ).await.map_err(sql_error)?;
                    (paused == 1).then_some("paused")
                }
            }
            DomainRouteState::Active if !work.intent.withdraw => {
                let changed = tx
                    .execute(
                        "UPDATE app_domains SET route_state='active',route_lease=NULL,
                        route_due=clock_timestamp()+interval '1 minute'
                     WHERE id=$1 AND route_attempts=$2 AND route_state IN ('preparing','active')
                       AND route_lease>clock_timestamp()",
                        &[&work.assignment, &work.attempt],
                    )
                    .await
                    .map_err(sql_error)?;
                (changed == 1 && !work.active).then_some("active")
            }
            _ => {
                let retry_delay = if observed == DomainRouteState::TlsPending {
                    60
                } else {
                    5
                };
                tx.execute(
                    "UPDATE app_domains SET route_lease=NULL,route_due=clock_timestamp()+make_interval(secs=>$3::int),
                       route_state=CASE WHEN route_state='active' THEN 'preparing' ELSE route_state END
                     WHERE id=$1 AND route_attempts=$2 AND route_lease>clock_timestamp()",
                    &[&work.assignment,&work.attempt,&retry_delay],
                ).await.map_err(sql_error)?;
                None
            }
        };
        // A withdrawal accepted while an activation was in flight can use
        // the released claim now. Only the exact attempt can clear it.
        if !work.intent.withdraw {
            tx.execute(
                "UPDATE app_domains SET route_lease=NULL,route_due=clock_timestamp()
                 WHERE id=$1 AND route_attempts=$2 AND route_state IN ('retiring','pausing') AND route_lease>clock_timestamp()",
                &[&work.assignment,&work.attempt],
            ).await.map_err(sql_error)?;
        }
        if let Some(state) = audit {
            tx.execute(
                "INSERT INTO app_domain_routing_audit (domain,project,attempt,state,request_id,reason)
                 VALUES ($1,$2,$3,$4,$5,$6)",
                &[
                    &work.assignment,
                    &work.project,
                    &work.attempt,
                    &state,
                    &request,
                    &work.pause_reason,
                ],
            )
            .await.map_err(sql_error)?;
        }
        tx.commit().await.map_err(sql_error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        domain::Project,
        {bind_project, open_pool},
    };
    use tokio_postgres::error::SqlState;

    #[tokio::test]
    #[ignore = "requires disposable PostgreSQL and the runtime roles"]
    async fn stale_attempts_cannot_release_domains_and_paused_routes_stay_reserved()
    -> anyhow::Result<()> {
        let admin = open_pool(&std::env::var("CLOUD_ADMIN_DSN")?)?;
        let mut db = admin.get().await?;
        let tx = db.transaction().await?;
        let [
            org_a,
            org_b,
            project_a,
            project_b,
            app_a,
            app_b,
            domain_a,
            domain_b,
        ] = crate::snowflake::Ids::new(&std::env::var("CLOUD_ADMIN_DSN")?)?
            .reserve()
            .await?;
        let instance = format!("routing-fixture-{org_a}");
        let host = format!("routing-{org_a}.example.test");
        let proof = format!("spitzli-verification={}", "a".repeat(64));
        for (org, project, app, domain, verified) in [
            (org_a, project_a, app_a, domain_a, true),
            (org_b, project_b, app_b, domain_b, false),
        ] {
            tx.execute("INSERT INTO workspaces VALUES ($1)", &[&org])
                .await?;
            tx.execute(
                "INSERT INTO projects (id,workspace,quota) VALUES ($1,$2,2)",
                &[&project, &org],
            )
            .await?;
            tx.execute(
                "INSERT INTO apps (project,id,name,image,replicas,generation,state,provider,observed_generation,http_port,readiness_path)
                 VALUES ($1,$2,'test','test',1,1,2,$3,1,8080,'/ready')",
                &[&project,&app,&instance],
            ).await?;
            tx.execute(
                "INSERT INTO app_domains (id,project,app,hostname,kind,challenge,challenge_expires_at,verified)
                 VALUES ($1,$2,$3,$4,'custom',$5,clock_timestamp()+interval '30 minutes',$6)",
                &[&domain,&project,&app,&host,&proof,&verified],
            ).await?;
        }
        tx.commit().await?;
        let store = PostgresDomainRoutes::open(&std::env::var("CLOUD_WORKER_DSN")?).await?;
        let waiting_tls = store.claim(&instance).await?.unwrap();
        let request = "c".repeat(32);
        store
            .finish(&waiting_tls, DomainRouteState::TlsPending, &request)
            .await?;
        assert!(store.claim(&instance).await?.is_none());
        let backoff: bool = db.query_one(
            "SELECT route_due>clock_timestamp()+interval '55 seconds' FROM app_domains WHERE id=$1",
            &[&domain_a],
        ).await?.get(0);
        assert!(backoff);
        db.execute(
            "UPDATE app_domains SET route_due=clock_timestamp() WHERE id=$1",
            &[&domain_a],
        )
        .await?;
        let delayed = store.claim(&instance).await?.unwrap();
        assert_eq!(delayed.assignment, domain_a);
        let runtime = open_pool(&std::env::var("CLOUD_DSN")?)?;
        let mut api = runtime.get().await?;
        let tx = api.transaction().await?;
        bind_project(&tx, Some(&Project(project_a))).await?;
        assert_eq!(
            tx.execute("DELETE FROM app_domains WHERE id=$1", &[&domain_a])
                .await?,
            0
        );
        tx.commit().await?;
        db.execute(
            "UPDATE apps SET state=3 WHERE project=$1 AND id=$2",
            &[&project_a, &app_a],
        )
        .await?;
        assert!(store.claim(&instance).await?.is_none());
        db.execute(
            "UPDATE app_domains SET route_lease=clock_timestamp()-interval '1 second' WHERE id=$1",
            &[&domain_a],
        )
        .await?;
        let retiring = store.claim(&instance).await?.unwrap();
        assert!(retiring.intent.withdraw);
        store
            .finish(&delayed, DomainRouteState::Active, &request)
            .await?;
        assert!(store.claim(&instance).await?.is_none());
        let claim_b = "UPDATE app_domains SET verified=true WHERE id=$1";
        assert_eq!(
            db.execute(claim_b, &[&domain_b]).await.unwrap_err().code(),
            Some(&SqlState::UNIQUE_VIOLATION)
        );
        store
            .finish(&retiring, DomainRouteState::Retired, &request)
            .await?;
        assert_eq!(db.execute(claim_b, &[&domain_b]).await?, 1);
        let published_b = store.claim(&instance).await?.unwrap();
        store
            .finish(&published_b, DomainRouteState::Active, &request)
            .await?;
        db.execute(
            "UPDATE apps SET state=4 WHERE project=$1 AND id=$2",
            &[&project_b, &app_b],
        )
        .await?;
        db.execute(
            "UPDATE app_domains SET route_due=clock_timestamp() WHERE id=$1",
            &[&domain_b],
        )
        .await?;
        let check_b = store.claim(&instance).await?.unwrap();
        assert!(!check_b.publishable);
        store.pause_unverified(&check_b).await?;
        let pausing = store.claim(&instance).await?.unwrap();
        assert!(pausing.intent.withdraw);
        store
            .finish(&pausing, DomainRouteState::Retired, &request)
            .await?;
        let row = db
            .query_one(
                "SELECT route_state,verified FROM app_domains WHERE id=$1",
                &[&domain_b],
            )
            .await?;
        assert_eq!(row.get::<_, &str>("route_state"), "paused");
        assert!(row.get::<_, bool>("verified"));
        assert!(store.claim(&instance).await?.is_none());
        Ok(())
    }
}
