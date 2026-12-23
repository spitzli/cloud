//! Operator-only provisioning for an isolated plugin database.

use std::{
    collections::BTreeMap,
    fs::{self, DirBuilder, File},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
};

use anyhow::{Context as _, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use hmac::{Hmac, Mac as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use tokio_postgres::Transaction;
use url::Url;

const JOB_SCHEMA: &str = include_str!("../../../crates/provider/src/jobs/schema.sql");
const RUNTIME_SCHEMA: &str = include_str!("plugin_runtime/schema.sql");
const MAX_SECRET: usize = 4096;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub admin_dsn_file: PathBuf,
    pub credentials_directory: PathBuf,
    #[serde(default)]
    pub installations: BTreeMap<String, Installation>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Installation {
    #[serde(default)]
    pub jobs: bool,
}

impl Settings {
    pub fn resolve_paths(&mut self, directory: &Path) {
        self.admin_dsn_file = directory.join(&self.admin_dsn_file);
        self.credentials_directory = directory.join(&self.credentials_directory);
    }
}

#[derive(Serialize)]
pub struct Provisioned {
    pub installation: String,
    pub schema: String,
    pub migration_role: String,
    pub runtime_role: String,
    pub migration_dsn_file: PathBuf,
    pub runtime_dsn_file: PathBuf,
    pub jobs_ready: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Credentials {
    migration: String,
    runtime: String,
}

pub async fn provision(
    settings: &Settings,
    installation: &str,
    install_jobs: bool,
) -> anyhow::Result<Provisioned> {
    ensure!(
        (1..=128).contains(&installation.len())
            && installation.as_bytes()[0].is_ascii_lowercase()
            && installation.bytes().all(|byte| {
                byte.is_ascii_lowercase()
                    || byte.is_ascii_digit()
                    || matches!(byte, b'.' | b'-' | b'_')
            }),
        "invalid plugin installation name"
    );
    let dsn = read_secret(&settings.admin_dsn_file)?;
    let base = admin_url(&dsn)?;
    let pool = super::open_pool(base.as_str()).context("configure local plugin database")?;
    let mut connection = match pool.get().await {
        Ok(connection) => connection,
        Err(deadpool_postgres::PoolError::Backend(error))
            if error.code() == Some(&tokio_postgres::error::SqlState::INVALID_CATALOG_NAME) =>
        {
            create_database(&base).await?;
            pool.get()
                .await
                .context("connect to prepared plugin database")?
        }
        Err(error) => return Err(error).context("connect to plugin database"),
    };
    let tx = connection.transaction().await?;
    // Use the Core bootstrap fence so neither initializer can claim the
    // other's empty database if operators accidentally point both at it.
    tx.batch_execute("SELECT pg_advisory_xact_lock(3940505263)")
        .await?;
    let database_id = prepare_database(&tx).await?;

    let digest = hex::encode(Sha256::digest(format!("{database_id}\0{installation}")));
    let key = &digest[..32];
    let schema = format!("spitzli_plugin_{key}");
    let migration_role = format!("{schema}_m");
    let runtime_role = format!("{schema}_r");

    let root = &settings.credentials_directory;
    private_directory(root)?;
    let directory = root.join(key);
    private_directory(&directory)?;
    let registered = tx
        .query_opt(
            "SELECT schema_name,migration_role,runtime_role,jobs_sha256
         FROM spitzli_plugin_admin.installations WHERE installation=$1",
            &[&installation],
        )
        .await?;
    if let Some(row) = &registered {
        ensure!(
            row.get::<_, &str>(0) == schema
                && row.get::<_, &str>(1) == migration_role
                && row.get::<_, &str>(2) == runtime_role,
            "plugin installation registry does not match the provisioned roles"
        );
    }
    let credentials = credentials(&directory, registered.is_some())?;
    if registered.is_none() {
        create_installation(
            &tx,
            installation,
            &schema,
            &migration_role,
            &runtime_role,
            &credentials,
        )
        .await?;
    }
    verify_installation(&tx, &schema, &migration_role, &runtime_role).await?;

    let mut jobs_ready = registered
        .as_ref()
        .and_then(|row| row.get::<_, Option<String>>(3));
    if install_jobs {
        let checksum = hex::encode(Sha256::digest(JOB_SCHEMA));
        match &jobs_ready {
            Some(existing) => ensure!(
                existing == &checksum,
                "plugin job migration checksum changed"
            ),
            None => {
                tx.batch_execute(&format!(
                    "SET LOCAL ROLE {migration_role};
                     SET LOCAL search_path TO {schema}, pg_catalog, pg_temp;
                     {JOB_SCHEMA}
                     RESET ROLE;
                     SET LOCAL search_path TO pg_catalog, pg_temp;"
                ))
                .await
                .context("apply plugin job migration")?;
                tx.execute(
                    "UPDATE spitzli_plugin_admin.installations SET jobs_sha256=$2 WHERE installation=$1",
                    &[&installation,&checksum],
                ).await?;
                jobs_ready = Some(checksum);
            }
        }
    }

    if jobs_ready.is_some() {
        // Preserve the installed jobs checksum on upgrade. The bootstrap
        // advisory lock serializes both the registry and each migration.
        tx.batch_execute(
            "CREATE TABLE IF NOT EXISTS spitzli_plugin_admin.runtime_migrations (
                installation text PRIMARY KEY REFERENCES spitzli_plugin_admin.installations,
                checksum text NOT NULL
            )",
        )
        .await?;
        let checksum = hex::encode(Sha256::digest(RUNTIME_SCHEMA));
        if let Some(row) = tx
            .query_opt(
                "SELECT checksum FROM spitzli_plugin_admin.runtime_migrations
                                      WHERE installation=$1",
                &[&installation],
            )
            .await?
        {
            ensure!(
                row.get::<_, &str>(0) == checksum,
                "plugin runtime migration checksum changed"
            );
        } else {
            tx.batch_execute(&format!(
                "SET LOCAL ROLE {migration_role};
                 SET LOCAL search_path TO {schema}, pg_catalog, pg_temp;
                 {RUNTIME_SCHEMA}
                 REVOKE ALL ON spitzli_runtime_identity FROM {runtime_role};
                 GRANT SELECT ON spitzli_runtime_identity TO {runtime_role};
                 REVOKE UPDATE,DELETE ON spitzli_runtime_receipts,spitzli_runtime_webhooks FROM {runtime_role};"
            )).await.context("apply private plugin runtime migration")?;
            tx.execute(
                "INSERT INTO spitzli_runtime_identity VALUES (true,$1,$2::name)",
                &[&installation, &runtime_role],
            )
            .await?;
            tx.batch_execute("RESET ROLE; SET LOCAL search_path TO pg_catalog,pg_temp;")
                .await?;
            tx.execute(
                "INSERT INTO spitzli_plugin_admin.runtime_migrations VALUES ($1,$2)",
                &[&installation, &checksum],
            )
            .await?;
        }
    }

    tx.commit().await?;
    // Stored passwords survive a crash between the PostgreSQL commit and
    // publishing the mountable credentials. Repeating provisioning repairs it.
    let migration_dsn_file = directory.join("migration.dsn");
    let runtime_dsn_file = directory.join("runtime.dsn");
    let migration_dsn = role_dsn(&base, &migration_role, &credentials.migration)?;
    let runtime_dsn = role_dsn(&base, &runtime_role, &credentials.runtime)?;
    tokio::try_join!(
        check_role_login(&migration_dsn, &migration_role, &schema),
        check_role_login(&runtime_dsn, &runtime_role, &schema),
    )?;
    write_private(&migration_dsn_file, migration_dsn.as_str().as_bytes())?;
    write_private(&runtime_dsn_file, runtime_dsn.as_str().as_bytes())?;
    tracing::info!(installation, schema, "plugin database schema reconciled");
    Ok(Provisioned {
        installation: installation.to_owned(),
        schema,
        migration_role,
        runtime_role,
        migration_dsn_file,
        runtime_dsn_file,
        jobs_ready: jobs_ready.is_some(),
    })
}

pub(super) fn admin_url(secret: &str) -> anyhow::Result<Url> {
    let url =
        Url::parse(secret.trim()).map_err(|_| anyhow::anyhow!("invalid plugin database URL"))?;
    let database = url.path().strip_prefix('/').unwrap_or_default();
    ensure!(
        matches!(url.scheme(), "postgres" | "postgresql")
            && url
                .host_str()
                .and_then(|host| host
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .parse::<std::net::IpAddr>()
                    .ok())
                .is_some_and(|host| host.is_loopback())
            && !url.username().is_empty()
            && url.query().is_none()
            && url.fragment().is_none()
            && (1..=63).contains(&database.len())
            && !matches!(database, "postgres" | "template0" | "template1")
            && database.as_bytes()[0].is_ascii_lowercase()
            && database
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_'),
        "plugin database requires a dedicated local PostgreSQL URL with a database name"
    );
    Ok(url)
}

async fn create_database(base: &Url) -> anyhow::Result<()> {
    let database = base.path().trim_start_matches('/');
    let mut maintenance = base.clone();
    maintenance.set_path("/postgres");
    let pool = super::open_pool(maintenance.as_str())?;
    let db = pool
        .get()
        .await
        .context("connect to PostgreSQL maintenance database")?;
    db.query_one(
        "SELECT pg_advisory_lock(hashtextextended('spitzli.plugin.database/' || $1,0))",
        &[&database],
    )
    .await?;
    let result: anyhow::Result<()> = async {
        if db
            .query_opt("SELECT 1 FROM pg_database WHERE datname=$1", &[&database])
            .await?
            .is_none()
        {
            // The target database is a validated literal identifier.
            db.batch_execute(&format!("CREATE DATABASE \"{database}\""))
                .await
                .context("create dedicated plugin database")?;
        }
        Ok(())
    }
    .await;
    let unlock = db
        .query_one(
            "SELECT pg_advisory_unlock(hashtextextended('spitzli.plugin.database/' || $1,0))",
            &[&database],
        )
        .await;
    result?;
    unlock?;
    Ok(())
}

async fn prepare_database(tx: &Transaction<'_>) -> anyhow::Result<String> {
    let row = tx
        .query_one(
            "SELECT to_regnamespace('spitzli_plugin_admin') IS NOT NULL,
                to_regclass('public.cloud_schema') IS NOT NULL,
                EXISTS (
                    SELECT 1 FROM pg_namespace
                    WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_'
                ) OR EXISTS (
                    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                    WHERE n.nspname='public'
                )",
            &[],
        )
        .await?;
    ensure!(
        !row.get::<_, bool>(1),
        "plugin provisioning requires a database separate from Core"
    );
    if !row.get::<_, bool>(0) {
        ensure!(
            !row.get::<_, bool>(2),
            "plugin provisioning requires a dedicated empty database for initial setup"
        );
        let database: String = tx.query_one("SELECT current_database()", &[]).await?.get(0);
        // admin_url restricts the database name to a literal identifier.
        tx.batch_execute(&format!(
            "REVOKE ALL ON DATABASE \"{database}\" FROM PUBLIC;
             REVOKE ALL ON SCHEMA public FROM PUBLIC;
             CREATE SCHEMA spitzli_plugin_admin;
             REVOKE ALL ON SCHEMA spitzli_plugin_admin FROM PUBLIC;
             CREATE TABLE spitzli_plugin_admin.database_identity (
                 singleton boolean PRIMARY KEY CHECK (singleton),
                 id text NOT NULL CHECK (id ~ '^[0-9a-f]{{64}}$')
             );
             REVOKE ALL ON spitzli_plugin_admin.database_identity FROM PUBLIC;
             CREATE TABLE spitzli_plugin_admin.installations (
                 installation text PRIMARY KEY,
                 schema_name name NOT NULL UNIQUE,
                 migration_role name NOT NULL UNIQUE,
                 runtime_role name NOT NULL UNIQUE,
                 jobs_sha256 text,
                 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
             );
             REVOKE ALL ON spitzli_plugin_admin.installations FROM PUBLIC;"
        ))
        .await
        .context("initialize dedicated plugin database")?;
        tx.execute(
            "INSERT INTO spitzli_plugin_admin.database_identity VALUES (true,$1)",
            &[&random_hex()?],
        )
        .await?;
    }
    Ok(tx
        .query_one(
            "SELECT id FROM spitzli_plugin_admin.database_identity WHERE singleton",
            &[],
        )
        .await?
        .try_get(0)?)
}

async fn create_installation(
    tx: &Transaction<'_>,
    installation: &str,
    schema: &str,
    migration: &str,
    runtime: &str,
    credentials: &Credentials,
) -> anyhow::Result<()> {
    let database: String = tx.query_one("SELECT current_database()", &[]).await?.get(0);
    let collision: bool = tx.query_one(
        "SELECT to_regnamespace($1) IS NOT NULL OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ($2,$3))",
        &[&schema,&migration,&runtime],
    ).await?.get(0);
    ensure!(
        !collision,
        "plugin schema or database roles already exist outside the installation registry"
    );
    let migration_verifier = verifier(&credentials.migration)?;
    let runtime_verifier = verifier(&credentials.runtime)?;
    tx.batch_execute(&format!(
        "CREATE ROLE {migration} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '{migration_verifier}';
         CREATE ROLE {runtime} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '{runtime_verifier}';
         GRANT CONNECT ON DATABASE \"{database}\" TO {migration}, {runtime};
         CREATE SCHEMA {schema} AUTHORIZATION {migration};
         REVOKE ALL ON SCHEMA {schema} FROM PUBLIC;
         GRANT USAGE ON SCHEMA {schema} TO {runtime};
         ALTER ROLE {migration} IN DATABASE \"{database}\" SET search_path TO {schema}, pg_catalog, pg_temp;
         ALTER ROLE {runtime} IN DATABASE \"{database}\" SET search_path TO pg_catalog, {schema}, pg_temp;
         ALTER DEFAULT PRIVILEGES FOR ROLE {migration} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
         ALTER DEFAULT PRIVILEGES FOR ROLE {migration} IN SCHEMA {schema}
             GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO {runtime};
         ALTER DEFAULT PRIVILEGES FOR ROLE {migration} IN SCHEMA {schema}
             GRANT USAGE, SELECT ON SEQUENCES TO {runtime};"
    )).await.context("create isolated plugin schema and roles")?;
    tx.execute(
        "INSERT INTO spitzli_plugin_admin.installations (installation,schema_name,migration_role,runtime_role)
         VALUES ($1,$2,$3,$4)",
        &[&installation,&schema,&migration,&runtime],
    ).await?;
    Ok(())
}

async fn verify_installation(
    tx: &Transaction<'_>,
    schema: &str,
    migration: &str,
    runtime: &str,
) -> anyhow::Result<()> {
    let compatible: bool = tx.query_one(
        "SELECT EXISTS (SELECT 1 FROM pg_namespace n JOIN pg_roles r ON r.oid=n.nspowner
            WHERE n.nspname=$1 AND r.rolname=$2)
         AND (SELECT count(*) FROM pg_roles r WHERE r.rolname IN ($2,$3)
            AND r.rolcanlogin AND NOT (r.rolinherit OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
            AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid))=2
         AND has_schema_privilege($3,$1,'USAGE') AND NOT has_schema_privilege($3,$1,'CREATE')
         AND NOT has_schema_privilege($3,'spitzli_plugin_admin','USAGE')",
        &[&schema,&migration,&runtime],
    ).await?.get(0);
    ensure!(
        compatible,
        "plugin schema ownership or runtime roles have drifted"
    );
    Ok(())
}

fn private_directory(path: &Path) -> anyhow::Result<()> {
    match DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error).context("create plugin credentials directory"),
    }
    let metadata = fs::symlink_metadata(path).context("inspect plugin credentials directory")?;
    ensure!(
        metadata.is_dir()
            && metadata.permissions().mode() & 0o077 == 0
            && metadata.uid() == rustix::process::geteuid().as_raw(),
        "plugin credentials directory must be private and cannot be a symlink"
    );
    Ok(())
}

pub(super) fn read_secret(path: &Path) -> anyhow::Result<String> {
    let fd = rustix::fs::open(
        path,
        rustix::fs::OFlags::RDONLY
            | rustix::fs::OFlags::NOFOLLOW
            | rustix::fs::OFlags::CLOEXEC
            | rustix::fs::OFlags::NONBLOCK,
        rustix::fs::Mode::empty(),
    )
    .context("open private plugin database secret file")?;
    let file = File::from(fd);
    let metadata = file
        .metadata()
        .context("inspect plugin database secret file")?;
    ensure!(
        metadata.is_file() && metadata.permissions().mode() & 0o077 == 0,
        "plugin database secret requires a private regular file"
    );
    let mut bytes = Vec::new();
    file.take((MAX_SECRET + 1) as u64).read_to_end(&mut bytes)?;
    ensure!(
        !bytes.is_empty() && bytes.len() <= MAX_SECRET,
        "invalid plugin database secret length"
    );
    String::from_utf8(bytes).map_err(|_| anyhow::anyhow!("plugin database secret must be UTF-8"))
}

fn credentials(directory: &Path, registered: bool) -> anyhow::Result<Credentials> {
    let path = directory.join("credentials.json");
    if path.try_exists()? {
        let stored: Credentials = serde_json::from_str(&read_secret(&path)?)
            .context("invalid plugin credential state")?;
        ensure!(
            [&stored.migration, &stored.runtime].into_iter().all(
                |value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
            ),
            "invalid generated plugin credential"
        );
        return Ok(stored);
    }
    ensure!(
        !registered,
        "plugin database exists but its private credential state is missing"
    );
    let stored = Credentials {
        migration: random_hex()?,
        runtime: random_hex()?,
    };
    write_private(&path, &serde_json::to_vec(&stored)?)?;
    Ok(stored)
}

fn random_hex() -> anyhow::Result<String> {
    let mut random = [0_u8; 32];
    getrandom::fill(&mut random)?;
    Ok(hex::encode(random))
}

fn verifier(password: &str) -> anyhow::Result<String> {
    const ITERATIONS: u32 = 4096;
    let mut salt = [0_u8; 16];
    getrandom::fill(&mut salt)?;
    let mut salted = [0_u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha256>(password.as_bytes(), &salt, ITERATIONS, &mut salted);
    let derive = |label: &[u8]| {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(&salted).expect("SHA256 HMAC supports a 32-byte key");
        mac.update(label);
        mac.finalize().into_bytes()
    };
    let stored = Sha256::digest(derive(b"Client Key"));
    let server = derive(b"Server Key");
    Ok(format!(
        "SCRAM-SHA-256${ITERATIONS}:{}${}:{}",
        STANDARD.encode(salt),
        STANDARD.encode(stored),
        STANDARD.encode(server)
    ))
}

fn role_dsn(base: &Url, role: &str, password: &str) -> anyhow::Result<Url> {
    let mut url = base.clone();
    url.set_username(role)
        .map_err(|_| anyhow::anyhow!("invalid plugin database username"))?;
    url.set_password(Some(password))
        .map_err(|_| anyhow::anyhow!("invalid plugin database password"))?;
    Ok(url)
}

async fn check_role_login(url: &Url, role: &str, schema: &str) -> anyhow::Result<()> {
    let pool = super::open_pool(url.as_str()).context("configure plugin role connection")?;
    let db = pool
        .get()
        .await
        .map_err(|_| anyhow::anyhow!("could not authenticate a provisioned plugin role"))?;
    let configured: bool = db
        .query_one(
            "SELECT session_user=$1::name AND $2::name=ANY(current_schemas(false))
           AND NOT 'public'::name=ANY(current_schemas(false))",
            &[&role, &schema],
        )
        .await?
        .get(0);
    ensure!(configured, "plugin role database search path has drifted");
    Ok(())
}

fn write_private(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    let parent = path
        .parent()
        .context("plugin credential file needs a directory")?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|error| error.error)?;
    File::open(parent)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_postgres::error::SqlState;

    #[tokio::test]
    #[ignore = "requires two disposable PostgreSQL databases in the sandbox"]
    async fn provisions_private_schemas_and_retries_without_rotating_credentials()
    -> anyhow::Result<()> {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("admin.dsn");
        let plugin_dsn = std::env::var("CLOUD_PLUGIN_DATABASE_TEST_DSN")?;
        write_private(&source, plugin_dsn.as_bytes())?;
        let settings = Settings {
            admin_dsn_file: source.clone(),
            credentials_directory: directory.path().join("credentials"),
            installations: BTreeMap::new(),
        };
        let namespace = "example.jobs.v1";
        let (first, retry) = tokio::try_join!(
            provision(&settings, namespace, true),
            provision(&settings, namespace, true),
        )?;
        let second = provision(&settings, "example.files.v1", false).await?;
        assert_eq!(first.schema, retry.schema);
        assert_ne!(first.schema, second.schema);
        assert!(first.jobs_ready);
        assert!(!second.jobs_ready);

        let runtime = read_secret(&first.runtime_dsn_file)?;
        let migration = read_secret(&first.migration_dsn_file)?;
        assert_ne!(runtime, migration);
        fs::remove_file(&first.runtime_dsn_file)?;
        let repaired = provision(&settings, namespace, true).await?;
        assert_eq!(read_secret(&repaired.runtime_dsn_file)?, runtime);
        assert_eq!(
            fs::metadata(&repaired.runtime_dsn_file)?
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        let owner_pool = super::super::open_pool(&migration)?;
        let runtime_pool = super::super::open_pool(&runtime)?;
        let neighbor_pool = super::super::open_pool(&read_secret(&second.runtime_dsn_file)?)?;
        let neighbor_owner_pool =
            super::super::open_pool(&read_secret(&second.migration_dsn_file)?)?;
        let owner = owner_pool.get().await?;
        let mut db = runtime_pool.get().await?;
        let mut neighbor = neighbor_pool.get().await?;
        let neighbor_owner = neighbor_owner_pool.get().await?;
        owner
            .batch_execute("CREATE TABLE example_records(id bigint PRIMARY KEY, message text)")
            .await?;
        neighbor_owner
            .batch_execute("CREATE TABLE example_records(id bigint PRIMARY KEY, message text)")
            .await?;
        db.batch_execute("INSERT INTO example_records VALUES (1,'first installation')")
            .await?;
        neighbor
            .batch_execute("INSERT INTO example_records VALUES (1,'second installation')")
            .await?;
        assert_eq!(
            db.query_one("SELECT message FROM example_records", &[])
                .await?
                .get::<_, &str>(0),
            "first installation"
        );
        assert_eq!(
            neighbor
                .query_one("SELECT message FROM example_records", &[])
                .await?
                .get::<_, &str>(0),
            "second installation"
        );
        assert!(
            db.query_one("SELECT to_regclass('spitzli_plugin_jobs') IS NOT NULL", &[])
                .await?
                .get::<_, bool>(0)
        );
        assert!(
            neighbor
                .query_one("SELECT to_regclass('spitzli_plugin_jobs') IS NULL", &[])
                .await?
                .get::<_, bool>(0)
        );
        use provider::jobs::{self, Job, Outcome};
        let second_jobs = provision(&settings, "example.files.v1", true).await?;
        assert_eq!(second_jobs.schema, second.schema);
        let job = || Job {
            project: 7,
            id: "same",
            kind: "report",
            request_id: "local-test",
            payload: b"fixture",
        };
        assert!(jobs::enqueue(&mut db, job()).await?);
        assert!(jobs::enqueue(&mut neighbor, job()).await?);
        let first_claim = jobs::claim(&db)
            .await?
            .context("expected job in first installation")?;
        let second_claim = jobs::claim(&neighbor)
            .await?
            .context("expected job in second installation")?;
        assert_eq!(first_claim.id(), second_claim.id());
        assert!(jobs::finish(&db, &first_claim, Outcome::Completed).await?);
        assert!(jobs::finish(&neighbor, &second_claim, Outcome::Completed).await?);

        for statement in [
            format!("SELECT * FROM {}.example_records", second.schema),
            format!(
                "INSERT INTO {}.example_records VALUES (2,'denied')",
                second.schema
            ),
            format!("CREATE TABLE {}.denied(id int)", first.schema),
            format!("SET ROLE {}", first.migration_role),
            "SELECT * FROM spitzli_plugin_admin.installations".to_owned(),
        ] {
            let failure = db.batch_execute(&statement).await.unwrap_err();
            assert_eq!(
                failure.code(),
                Some(&SqlState::INSUFFICIENT_PRIVILEGE),
                "{statement}"
            );
        }
        let failure = owner
            .batch_execute(&format!("SELECT * FROM {}.example_records", second.schema))
            .await
            .unwrap_err();
        assert_eq!(failure.code(), Some(&SqlState::INSUFFICIENT_PRIVILEGE));

        let core_dsn = std::env::var("CLOUD_ADMIN_DSN")?;
        write_private(&source, core_dsn.as_bytes())?;
        let refused = provision(&settings, "example.refuse.v1", false)
            .await
            .err()
            .context("provisioned against Core")?;
        assert!(refused.to_string().contains("separate from Core"));
        let rejected = super::super::migrate(&plugin_dsn).await.unwrap_err();
        assert!(format!("{rejected:#}").contains("separate from plugins"));
        Ok(())
    }
}
