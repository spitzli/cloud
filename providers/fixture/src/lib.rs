use deadpool_postgres::{Manager, Pool, Runtime};
use tokio_postgres::NoTls;
use wire::hosting::{
    Allocation, AllocationState, Capabilities, ConfigStatus, HostingConfig, Observation,
    ResourceRef,
};

use provider::{CONTRACT, Call, Error, MAX_REPLICAS, Provider, validate_image};

pub struct Fixture {
    pool: Pool,
}

impl Fixture {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        let config: tokio_postgres::Config = dsn.parse()?;
        anyhow::ensure!(
            config.get_hosts().iter().all(|host| match host {
                tokio_postgres::config::Host::Tcp(host) => host
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback()),
                tokio_postgres::config::Host::Unix(_) => true,
            }),
            "fixture database requires a local connection"
        );
        let pool = Pool::builder(Manager::new(config, NoTls))
            .runtime(Runtime::Tokio1)
            .wait_timeout(Some(std::time::Duration::from_secs(2)))
            .max_size(4)
            .build()?;
        let mut connection = pool.get().await?;
        let tx = connection.transaction().await?;
        tx.batch_execute(
            "SELECT pg_advisory_xact_lock(3940505265);
             CREATE TABLE IF NOT EXISTS fixture_allocations (
                id bigint PRIMARY KEY CHECK (id > 0), operation bigint NOT NULL CHECK (operation > 0), generation bigint NOT NULL,
                image text NOT NULL, replicas bigint NOT NULL, deleted boolean NOT NULL
             )",
        )
        .await?;
        let columns: i64 = tx
            .query_one(
                "SELECT count(*) FROM pg_attribute WHERE attrelid = 'fixture_allocations'::regclass
             AND attname IN ('id', 'operation') AND atttypid = 'bigint'::regtype",
                &[],
            )
            .await?
            .try_get(0)?;
        anyhow::ensure!(
            columns == 2,
            "unsupported fixture schema; initialize a fresh database"
        );
        tx.commit().await?;
        Ok(Self { pool })
    }

    async fn apply(&self, input: Allocation, delete: bool) -> Result<Observation, Error> {
        if input.http.is_some() {
            return Err(Error::Invalid);
        }
        let id = wire::id::parse(&input.resource).ok_or(Error::Invalid)?;
        let operation = wire::id::parse(&input.operation).ok_or(Error::Invalid)?;
        if input.generation == 0
            || (!delete
                && (!(1..=MAX_REPLICAS).contains(&input.replicas) || !validate_image(&input.image)))
        {
            return Err(Error::Invalid);
        }
        let client = self.pool.get().await.map_err(|_| Error::Unavailable)?;
        // A tombstone fences delayed Ensure calls after deletion.
        let row = client.query_opt(
            "INSERT INTO fixture_allocations AS current (id, operation, generation, image, replicas, deleted)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (id) DO UPDATE SET operation=EXCLUDED.operation,
               generation=EXCLUDED.generation, image=EXCLUDED.image, replicas=EXCLUDED.replicas,
               deleted=EXCLUDED.deleted
             WHERE NOT current.deleted AND current.generation < EXCLUDED.generation
             RETURNING generation, deleted, operation, image, replicas",
            &[&id, &operation, &i64::from(input.generation), &input.image, &i64::from(input.replicas), &delete],
        ).await.map_err(|_| Error::Unavailable)?;
        let row = match row {
            Some(row) => row,
            None => client.query_one(
                "SELECT generation, deleted, operation, image, replicas FROM fixture_allocations WHERE id=$1", &[&id]
            ).await.map_err(|_| Error::Unavailable)?,
        };
        let observation = observe_row(id, &row)?;
        if observation.generation == input.generation
            && (row
                .try_get::<_, i64>("operation")
                .map_err(|_| Error::Unavailable)?
                != operation
                || row
                    .try_get::<_, String>("image")
                    .map_err(|_| Error::Unavailable)?
                    != input.image
                || row
                    .try_get::<_, i64>("replicas")
                    .map_err(|_| Error::Unavailable)?
                    != i64::from(input.replicas)
                || row
                    .try_get::<_, bool>("deleted")
                    .map_err(|_| Error::Unavailable)?
                    != delete)
        {
            return Err(Error::Invalid);
        }
        Ok(observation)
    }
}

fn observe_row(id: i64, row: &tokio_postgres::Row) -> Result<Observation, Error> {
    let deleted: bool = row.try_get("deleted").map_err(|_| Error::Unavailable)?;
    let generation: i64 = row.try_get("generation").map_err(|_| Error::Unavailable)?;
    Ok(Observation {
        state: if deleted {
            AllocationState::Deleted
        } else {
            AllocationState::Ready
        }
        .into(),
        generation: generation.try_into().map_err(|_| Error::Unavailable)?,
        external_ref: Some(id.to_string()),
        operation: None,
    })
}

impl Provider for Fixture {
    fn inspect(&self) -> Call<'_, Capabilities> {
        Box::pin(async {
            Ok(Capabilities {
                contract: CONTRACT.into(),
                private_http: false,
                domain_routes: false,
                max_replicas: MAX_REPLICAS,
            })
        })
    }

    fn validate(&self, config: HostingConfig) -> Call<'_, ConfigStatus> {
        Box::pin(async move {
            Ok(ConfigStatus {
                valid: !config.instance.is_empty()
                    && config.instance.len() <= 64
                    && config.database_secret_ref == "env:FIXTURE_DSN",
            })
        })
    }

    fn ensure(&self, input: Allocation) -> Call<'_, Observation> {
        Box::pin(self.apply(input, false))
    }

    fn observe(&self, input: ResourceRef) -> Call<'_, Observation> {
        Box::pin(async move {
            let id = wire::id::parse(&input.resource).ok_or(Error::Invalid)?;
            let client = self.pool.get().await.map_err(|_| Error::Unavailable)?;
            let row = client
                .query_opt(
                    "SELECT generation, deleted FROM fixture_allocations WHERE id=$1",
                    &[&id],
                )
                .await
                .map_err(|_| Error::Unavailable)?;
            match row {
                Some(row) => observe_row(id, &row),
                None => Ok(Observation {
                    state: AllocationState::Absent.into(),
                    generation: 0,
                    external_ref: None,
                    operation: None,
                }),
            }
        })
    }

    fn delete(&self, input: Allocation) -> Call<'_, Observation> {
        Box::pin(self.apply(input, true))
    }
}
