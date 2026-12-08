use serde::Serialize;
use tokio_postgres::{IsolationLevel, Row};
use wire::cloud::FailureCode;

use super::{PostgresStore, migrations, open_pool, snowflake};
use crate::{domain::Result, identity::AccountActor};

const ACCOUNT_ACTION: &str = "account.workspaces";
const PAGE_LIMIT: usize = 50;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Backend {
    Sftp,
    S3,
}

impl Backend {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "sftp" => Some(Self::Sftp),
            "s3" => Some(Self::S3),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Sftp => "sftp",
            Self::S3 => "s3",
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAreaSummary {
    id: String,
    name: String,
    backend: Backend,
    quota_bytes: String,
    status: &'static str,
}

impl FileAreaSummary {
    fn from_row(row: &Row) -> Result<Self> {
        let backend: &str = row.try_get("backend")?;
        Ok(Self {
            id: row.try_get::<_, i64>("id")?.to_string(),
            name: row.try_get("name")?,
            backend: Backend::parse(backend).ok_or(FailureCode::Unavailable)?,
            quota_bytes: row.try_get::<_, i64>("quota_bytes")?.to_string(),
            status: "registered",
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileAreaPage {
    items: Vec<FileAreaSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}

impl PostgresStore {
    pub(crate) async fn list_file_areas(
        &self,
        account: &AccountActor,
        workspace: i64,
        after: i64,
        request_id: &str,
    ) -> Result<FileAreaPage> {
        let mut items = self
            .read_file_areas(account, workspace, None, after, request_id)
            .await?;
        let next_cursor = if items.len() > PAGE_LIMIT {
            items.truncate(PAGE_LIMIT);
            items.last().map(|area| area.id.clone())
        } else {
            None
        };
        Ok(FileAreaPage { items, next_cursor })
    }

    pub(crate) async fn get_file_area(
        &self,
        account: &AccountActor,
        workspace: i64,
        area: i64,
        request_id: &str,
    ) -> Result<FileAreaSummary> {
        self.read_file_areas(account, workspace, Some(area), 0, request_id)
            .await?
            .pop()
            .ok_or_else(|| FailureCode::NotFound.into())
    }

    async fn read_file_areas(
        &self,
        account: &AccountActor,
        workspace: i64,
        area: Option<i64>,
        after: i64,
        request_id: &str,
    ) -> Result<Vec<FileAreaSummary>> {
        let mut db = self.pool.get().await?;
        // Policy, audit decision and visible rows all need the same membership snapshot.
        let tx = db
            .build_transaction()
            .isolation_level(IsolationLevel::RepeatableRead)
            .start()
            .await?;
        let principal = Self::bind_actor(&tx, account.actor(), ACCOUNT_ACTION, None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let allowed: bool = tx
            .query_one(
                "SELECT public.audit_file_area_read($1,$2,$3)",
                &[&workspace, &area, &request_id],
            )
            .await?
            .try_get(0)?;
        let items = if allowed {
            tx.query(
                "SELECT id,name,backend,quota_bytes FROM file_areas
                 WHERE workspace=$1 AND ($2::bigint IS NULL OR id=$2) AND id>$3 ORDER BY id LIMIT $4",
                &[&workspace, &area, &after, &((PAGE_LIMIT + 1) as i64)],
            ).await?.iter().map(FileAreaSummary::from_row).collect::<Result<Vec<_>>>()?
        } else {
            Vec::new()
        };
        tx.commit().await?;
        tracing::info!(
            workspace,
            ?area,
            principal,
            request_id,
            action = if area.is_some() { "get" } else { "list" },
            allowed,
            "file area metadata access"
        );
        if allowed {
            Ok(items)
        } else {
            Err(FailureCode::NotFound.into())
        }
    }
}

/// Trusted operator references for an existing placement. No backend requests are made here.
pub struct FileAreaRegistration<'a> {
    pub workspace: i64,
    pub name: &'a str,
    pub backend: &'a str,
    pub instance: &'a str,
    pub root: &'a str,
    pub credential_ref: &'a str,
    pub quota_bytes: i64,
}

fn placement_ref(value: &str) -> bool {
    value.len() <= 63
        && value
            .as_bytes()
            .first()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && value.bytes().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'.' | b'-')
        })
}

fn canonical_root(value: &str) -> bool {
    if value == "/" {
        return true;
    }
    value.len() <= 512
        && value.strip_prefix('/').is_some_and(|path| {
            path.split('/').all(|segment| {
                !matches!(segment, "" | "." | "..")
                    && segment
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
            })
        })
}

pub async fn register_area(
    dsn: &str,
    registration: FileAreaRegistration<'_>,
) -> anyhow::Result<FileAreaSummary> {
    let FileAreaRegistration {
        workspace,
        name,
        backend,
        instance,
        root,
        credential_ref,
        quota_bytes,
    } = registration;
    let backend =
        Backend::parse(backend).ok_or_else(|| anyhow::anyhow!("backend must be sftp or s3"))?;
    let name = name.trim();
    anyhow::ensure!(
        (1..=96).contains(&name.chars().count()) && !name.chars().any(char::is_control),
        "invalid area name"
    );
    anyhow::ensure!(
        workspace > 0 && quota_bytes > 0,
        "workspace and quota must be positive"
    );
    anyhow::ensure!(
        placement_ref(instance) && placement_ref(credential_ref) && canonical_root(root),
        "invalid placement reference"
    );
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|_| anyhow::anyhow!("could not generate request ID"))?;
    let request_id = hex::encode(random);
    let pool = open_pool(dsn)?;
    let mut db = pool.get().await?;
    migrations::verify(&**db).await?;
    let tx = db.transaction().await?;
    anyhow::ensure!(
        tx.query_opt(
            "SELECT id FROM organizations WHERE id=$1 FOR UPDATE",
            &[&workspace]
        )
        .await?
        .is_some(),
        "workspace does not exist"
    );
    if let Some(row) = tx
        .query_opt(
            "SELECT id,name,backend,backend_instance,assigned_root,credential_ref,quota_bytes
         FROM file_areas WHERE workspace=$1 AND name=$2",
            &[&workspace, &name],
        )
        .await?
    {
        anyhow::ensure!(
            row.try_get::<_, &str>("backend")? == backend.as_str()
                && row.try_get::<_, &str>("backend_instance")? == instance
                && row.try_get::<_, &str>("assigned_root")? == root
                && row.try_get::<_, &str>("credential_ref")? == credential_ref
                && row.try_get::<_, i64>("quota_bytes")? == quota_bytes,
            "file area registration already exists with different placement or quota"
        );
        return Ok(FileAreaSummary::from_row(&row)?);
    }
    // Different workspaces must serialize checks for roots on the same backend namespace.
    tx.query_one(
        "SELECT pg_advisory_xact_lock(39405055, hashtext($1 || ':' || $2))",
        &[&backend.as_str(), &instance],
    )
    .await?;
    let overlaps: bool = tx
        .query_one(
            "SELECT EXISTS(SELECT 1 FROM file_areas
          WHERE backend=$1 AND backend_instance=$2
            AND (assigned_root='/' OR $3='/' OR assigned_root=$3
                 OR starts_with(assigned_root,$3 || '/') OR starts_with($3,assigned_root || '/')))",
            &[&backend.as_str(), &instance, &root],
        )
        .await?
        .try_get(0)?;
    anyhow::ensure!(
        !overlaps,
        "assigned root overlaps a registered area on this backend instance"
    );
    let id = snowflake::next(&tx).await?;
    let inserted = tx.query_one(
        "INSERT INTO file_areas (workspace,id,name,backend,backend_instance,assigned_root,credential_ref,quota_bytes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,name,backend,quota_bytes",
        &[&workspace, &id, &name, &backend.as_str(), &instance, &root, &credential_ref, &quota_bytes],
    ).await?;
    tx.execute(
        "INSERT INTO file_area_audit (workspace,area,request_id,operator,action,allowed)
         VALUES ($1,$2,$3,session_user,'register',true)",
        &[&workspace, &id, &request_id],
    )
    .await?;
    let result = FileAreaSummary::from_row(&inserted)?;
    tx.commit().await?;
    tracing::info!(
        workspace,
        area = id,
        request_id,
        "file area placement registered"
    );
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_opaque_references_and_canonical_roots() {
        assert!(placement_ref("sftp-001.example"));
        assert!(!placement_ref("file:///run/secrets/key"));
        assert!(!placement_ref("A"));
        assert!(canonical_root("/"));
        assert!(canonical_root("/workspace-1/files.v2"));
        for path in [
            "",
            "relative",
            "/workspace/../shared",
            "/foo//bar",
            "/foo/",
            "/./foo",
            "/a%2fb",
        ] {
            assert!(!canonical_root(path), "{path}");
        }
    }

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn file_area_registration_and_rls() -> anyhow::Result<()> {
        let admin_dsn = std::env::var("CLOUD_ADMIN_DSN")?;
        let admin = PostgresStore::open_admin(&admin_dsn).await?;
        let api = PostgresStore::open(&std::env::var("CLOUD_DSN")?, None).await?;
        let issuer = "https://file-area-fixture.example";
        let first = "file-area-fixture-first";
        let second = "file-area-fixture-second";
        let mut db = admin.pool.get().await?;
        let mut workspaces = Vec::new();
        for subject in [first, second] {
            let tx = db.transaction().await?;
            tx.query_one(
                "SELECT set_config('cloud.issuer',$1,true),set_config('cloud.subject',$2,true)",
                &[&issuer, &subject],
            )
            .await?;
            let [principal, workspace, project] = snowflake::reserve(&tx).await?;
            let workspace: i64 = tx
                .query_one(
                    "SELECT workspace_id FROM public.ensure_personal_workspace($1,$2,$3,$4)",
                    &[&principal, &workspace, &project, &"c".repeat(32)],
                )
                .await?
                .try_get(0)?;
            tx.commit().await?;
            workspaces.push(workspace);
        }
        let [first_workspace, second_workspace] = workspaces.as_slice() else {
            anyhow::bail!("expected two workspaces");
        };
        let instance = format!("fixture-{first_workspace}");
        let primary = || FileAreaRegistration {
            workspace: *first_workspace,
            name: "Primary files",
            backend: "sftp",
            instance: &instance,
            root: "/assigned/area",
            credential_ref: &instance,
            quota_bytes: 4096,
        };
        let original = register_area(&admin_dsn, primary()).await?;
        assert_eq!(register_area(&admin_dsn, primary()).await?.id, original.id);
        assert!(
            register_area(
                &admin_dsn,
                FileAreaRegistration {
                    quota_bytes: 8192,
                    ..primary()
                }
            )
            .await
            .is_err()
        );
        assert!(
            register_area(
                &admin_dsn,
                FileAreaRegistration {
                    workspace: *second_workspace,
                    root: "/assigned/area/nested",
                    credential_ref: "test-nested-credential",
                    ..primary()
                }
            )
            .await
            .is_err()
        );
        let area: i64 = original.id.parse()?;

        let account_actor = |subject: &str| crate::identity::Actor {
            issuer: issuer.into(),
            subject: subject.into(),
            expiry: u64::MAX,
            scopes: Some(vec![ACCOUNT_ACTION.into()]),
            mcp_token_hash: None,
        };
        let mut restricted = api.pool.get().await?;
        for (subject, own, cross) in [
            (first, first_workspace, second_workspace),
            (second, second_workspace, first_workspace),
        ] {
            let actor = account_actor(subject);
            let tx = restricted.transaction().await?;
            PostgresStore::bind_actor(&tx, &actor, ACCOUNT_ACTION, None)
                .await?
                .unwrap();
            let allowed: bool = tx
                .query_one(
                    "SELECT public.audit_file_area_read($1,NULL,$2)",
                    &[own, &"a".repeat(32)],
                )
                .await?
                .try_get(0)?;
            assert!(allowed);
            let denied: bool = tx
                .query_one(
                    "SELECT public.audit_file_area_read($1,$2,$3)",
                    &[cross, &area, &"b".repeat(32)],
                )
                .await?
                .try_get(0)?;
            assert!(!denied);
            let rows = tx
                .query(
                    "SELECT id,name,backend,quota_bytes FROM file_areas ORDER BY id",
                    &[],
                )
                .await?;
            assert_eq!(rows.len(), usize::from(subject == first));
            if let Some(row) = rows.first() {
                assert_eq!(FileAreaSummary::from_row(row)?.id, original.id);
            }
            tx.commit().await?;
        }
        assert!(
            restricted
                .query("SELECT assigned_root FROM file_areas", &[])
                .await
                .is_err()
        );
        assert!(
            restricted
                .execute("DELETE FROM file_area_audit", &[])
                .await
                .is_err()
        );
        db.execute(
            "INSERT INTO workspace_memberships (workspace,principal,role,joined_at)
             SELECT $1,id.principal,'owner',clock_timestamp()
             FROM identities id WHERE id.issuer=$2 AND id.subject=$3",
            &[first_workspace, &issuer, &second],
        )
        .await?;
        let tx = restricted.transaction().await?;
        let principal: i64 = db
            .query_one(
                "SELECT principal FROM identities WHERE issuer=$1 AND subject=$2",
                &[&issuer, &first],
            )
            .await?
            .try_get(0)?;
        PostgresStore::bind_actor(&tx, &account_actor(second), ACCOUNT_ACTION, None)
            .await?
            .unwrap();
        let revoked: Option<i32> = tx
            .query_one(
                "SELECT public.revoke_workspace_member($1,$2,$3)",
                &[first_workspace, &principal, &"d".repeat(32)],
            )
            .await?
            .try_get(0)?;
        assert_eq!(revoked, Some(1));
        tx.commit().await?;
        let tx = restricted.transaction().await?;
        PostgresStore::bind_actor(&tx, &account_actor(first), ACCOUNT_ACTION, None)
            .await?
            .unwrap();
        let denied: bool = tx
            .query_one(
                "SELECT public.audit_file_area_read($1,$2,$3)",
                &[first_workspace, &area, &"e".repeat(32)],
            )
            .await?
            .try_get(0)?;
        assert!(!denied);
        assert!(tx.query("SELECT id FROM file_areas", &[]).await?.is_empty());
        tx.commit().await?;

        let (left, right) = tokio::join!(
            register_area(
                &admin_dsn,
                FileAreaRegistration {
                    name: "Race root",
                    root: "/new/claim",
                    credential_ref: "test-race-first",
                    ..primary()
                }
            ),
            register_area(
                &admin_dsn,
                FileAreaRegistration {
                    workspace: *second_workspace,
                    name: "Race nested",
                    root: "/new/claim/nested",
                    credential_ref: "test-race-second",
                    ..primary()
                }
            ),
        );
        assert_ne!(left.is_ok(), right.is_ok());
        let count: i64 = db
            .query_one(
                "SELECT count(*) FROM file_area_audit WHERE (workspace=$1 OR workspace=$2)",
                &[first_workspace, second_workspace],
            )
            .await?
            .try_get(0)?;
        assert_eq!(count, 7);
        let tx = restricted.transaction().await?;
        PostgresStore::bind_actor(&tx, &account_actor(first), ACCOUNT_ACTION, None)
            .await?
            .unwrap();
        for attempt in 0..36 {
            let request = format!("{attempt:032x}");
            let denied: bool = tx
                .query_one(
                    "SELECT NOT public.audit_file_area_read($1,$2,$3)",
                    &[first_workspace, &area, &request],
                )
                .await?
                .try_get(0)?;
            assert!(denied);
        }
        tx.commit().await?;
        assert_eq!(
            db.query_one(
                "SELECT count(*) FROM file_area_audit WHERE actor=$1 AND NOT allowed",
                &[&principal]
            )
            .await?
            .get::<_, i64>(0),
            32
        );
        Ok(())
    }
}
