use deadpool_postgres::Pool;
use tokio_postgres::GenericClient;

struct Migration {
    version: i32,
    name: &'static str,
    sql: &'static str,
}

const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 3,
        name: "snowflake",
        sql: include_str!("../../../migrations/0003_snowflake.sql"),
    },
    Migration {
        version: 4,
        name: "provider_reconciliation",
        sql: include_str!("../../../migrations/0004_provider_reconciliation.sql"),
    },
    Migration {
        version: 5,
        name: "identity_link_audit",
        sql: include_str!("../../../migrations/0005_identity_link_audit.sql"),
    },
    Migration {
        version: 6,
        name: "tenant_rls",
        sql: include_str!("../../../migrations/0006_tenant_rls.sql"),
    },
];

impl Migration {
    async fn checksum(&self, db: &impl GenericClient) -> anyhow::Result<String> {
        Ok(db
            .query_one(
                "SELECT encode(sha256(convert_to($1,'UTF8')),'hex')",
                &[&self.sql],
            )
            .await?
            .try_get(0)?)
    }

    fn check(&self, row: &tokio_postgres::Row, checksum: &str) -> anyhow::Result<()> {
        let version: i32 = row.try_get("version")?;
        let name: &str = row.try_get("name")?;
        let recorded: &str = row.try_get("checksum")?;
        anyhow::ensure!(
            version == self.version,
            "unexpected Cloud migration {version}; expected {}",
            self.version
        );
        anyhow::ensure!(
            name == self.name && recorded == checksum,
            "Cloud migration {version} has changed since it was applied"
        );
        Ok(())
    }
}

pub(super) async fn verify(db: &impl GenericClient) -> anyhow::Result<()> {
    let rows = db
        .query(
            "SELECT version,name,checksum FROM cloud_schema ORDER BY version",
            &[],
        )
        .await?;
    anyhow::ensure!(
        rows.len() == MIGRATIONS.len(),
        "Cloud schema version does not match this binary; check the migration ledger"
    );
    for (migration, row) in MIGRATIONS.iter().zip(&rows) {
        migration.check(row, &migration.checksum(db).await?)?;
    }
    Ok(())
}

pub(super) async fn run(pool: &Pool) -> anyhow::Result<()> {
    use anyhow::Context as _;

    let mut connection = pool.get().await?;
    let tx = connection.transaction().await?;
    tx.batch_execute(
        "SELECT pg_advisory_xact_lock(3940505263);
         CREATE TABLE IF NOT EXISTS cloud_schema (
            version integer PRIMARY KEY,
            name text NOT NULL,
            checksum text NOT NULL,
            applied_at timestamptz
         );",
    )
    .await?;

    let metadata_columns: i64 = tx
        .query_one(
            "SELECT count(*) FROM pg_attribute WHERE attrelid='cloud_schema'::regclass
         AND attname IN ('name','checksum','applied_at') AND NOT attisdropped",
            &[],
        )
        .await?
        .try_get(0)?;
    let legacy = match metadata_columns {
        0 => true,
        3 => false,
        _ => anyhow::bail!("incomplete Cloud migration ledger"),
    };
    if legacy {
        tx.batch_execute(
            "ALTER TABLE cloud_schema ADD COLUMN name text,
             ADD COLUMN checksum text, ADD COLUMN applied_at timestamptz;",
        )
        .await?;
    }

    let applied = tx
        .query(
            "SELECT version,name,checksum FROM cloud_schema ORDER BY version",
            &[],
        )
        .await?;
    anyhow::ensure!(
        applied.len() <= MIGRATIONS.len(),
        "Cloud database is newer than this binary"
    );
    for (index, migration) in MIGRATIONS.iter().enumerate() {
        let checksum = migration.checksum(&*tx).await?;
        if let Some(row) = applied.get(index) {
            let version: i32 = row.try_get("version")?;
            anyhow::ensure!(
                version == migration.version,
                "unexpected Cloud migration {version}; expected {}",
                migration.version
            );
            if legacy {
                anyhow::ensure!(
                    version <= 4,
                    "Cloud migration {version} is missing its ledger metadata"
                );
                tx.execute(
                    "UPDATE cloud_schema SET name=$2,checksum=$3 WHERE version=$1",
                    &[&version, &migration.name, &checksum],
                )
                .await?;
            } else {
                migration.check(row, &checksum)?;
            }
        } else {
            tx.batch_execute(migration.sql).await.with_context(|| {
                format!(
                    "apply Cloud migration {} ({})",
                    migration.version, migration.name
                )
            })?;
            tx.execute(
                "INSERT INTO cloud_schema (version,name,checksum,applied_at) VALUES ($1,$2,$3,clock_timestamp())",
                &[&migration.version, &migration.name, &checksum],
            ).await?;
        }
    }

    if legacy {
        tx.batch_execute(
            "ALTER TABLE cloud_schema ALTER COLUMN name SET NOT NULL,
             ALTER COLUMN checksum SET NOT NULL;",
        )
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::postgres::open_pool;

    #[test]
    fn embedded_plan_matches_the_numbered_files() {
        let mut files: Vec<_> =
            std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/migrations"))
                .unwrap()
                .map(|file| file.unwrap().file_name().into_string().unwrap())
                .filter(|file| file.ends_with(".sql"))
                .collect();
        files.sort();
        let plan: Vec<_> = MIGRATIONS
            .iter()
            .map(|migration| format!("{:04}_{}.sql", migration.version, migration.name))
            .collect();
        assert_eq!(files, plan);
        assert!(
            MIGRATIONS
                .windows(2)
                .all(|pair| pair[0].version < pair[1].version)
        );
    }

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn upgrades_existing_snowflakes_and_rejects_migration_drift() -> anyhow::Result<()> {
        let pool = open_pool(&std::env::var("CLOUD_MIGRATIONS_DSN")?)?;
        let db = pool.get().await?;
        db.batch_execute(MIGRATIONS[0].sql).await?;
        db.batch_execute(
            "CREATE TABLE cloud_schema (version integer PRIMARY KEY);
             INSERT INTO cloud_schema VALUES (3);
             INSERT INTO organizations (id) VALUES (42);
             ALTER TABLE operations ADD COLUMN provider_started boolean NOT NULL DEFAULT false;",
        )
        .await?;
        let failed = run(&pool).await.unwrap_err();
        assert!(failed.to_string().contains("apply Cloud migration 4"));
        assert_eq!(
            db.query_one("SELECT version FROM cloud_schema", &[])
                .await?
                .get::<_, i32>(0),
            3
        );
        assert!(
            db.query_one("SELECT checksum FROM cloud_schema", &[])
                .await
                .is_err()
        );
        db.batch_execute("ALTER TABLE operations DROP COLUMN provider_started")
            .await?;

        tokio::try_join!(run(&pool), run(&pool))?;
        let history = db.query(
            "SELECT version,name,checksum,applied_at IS NOT NULL FROM cloud_schema ORDER BY version", &[],
        ).await?;
        assert_eq!(history.len(), MIGRATIONS.len());
        assert_eq!(history[0].get::<_, i32>(0), 3);
        assert_eq!(history[0].get::<_, &str>(1), "snowflake");
        assert_eq!(history[0].get::<_, &str>(2).len(), 64);
        assert!(!history[0].get::<_, bool>(3));
        assert_eq!(history[1].get::<_, i32>(0), 4);
        assert!(history[1].get::<_, bool>(3));
        assert_eq!(history[2].get::<_, i32>(0), 5);
        assert!(history[2].get::<_, bool>(3));
        assert_eq!(
            db.query_one("SELECT id FROM organizations", &[])
                .await?
                .get::<_, i64>(0),
            42
        );

        db.execute(
            "UPDATE cloud_schema SET checksum='changed' WHERE version=3",
            &[],
        )
        .await?;
        assert!(
            verify(&**db)
                .await
                .unwrap_err()
                .to_string()
                .contains("has changed")
        );
        assert!(
            run(&pool)
                .await
                .unwrap_err()
                .to_string()
                .contains("has changed")
        );
        Ok(())
    }
}
