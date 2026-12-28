use crate::{PostgresStore, domain::Result, pool_error, runtime_pool, sql_error};
use deadpool_postgres::Pool;
use spitzli_storage::file_objects::*;
use spitzli_storage::pagination::PageRequest;
use tokio_postgres::{Row, types::ToSql};
use wire::cloud::FailureCode;

fn random_token() -> Result<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| FailureCode::Unavailable)?;
    Ok(hex::encode(bytes))
}

fn metadata(row: &Row) -> Result<FileObject> {
    Ok(FileObject {
        id: row.try_get("id").map_err(sql_error)?,
        name: row.try_get("name").map_err(sql_error)?,
        size_bytes: row
            .try_get::<_, i64>("size_bytes")
            .map_err(sql_error)?
            .to_string(),
        sha256: row.try_get("sha256").map_err(sql_error)?,
    })
}

fn placement(row: &Row) -> Result<FilePlacement> {
    let settings: serde_json::Value = row.try_get("managed").map_err(sql_error)?;
    Ok(FilePlacement {
        backend: row.try_get("backend").map_err(sql_error)?,
        backend_instance: row.try_get("backend_instance").map_err(sql_error)?,
        assigned_root: row.try_get("assigned_root").map_err(sql_error)?,
        credential_ref: row.try_get("credential_ref").map_err(sql_error)?,
        managed_config: Some(
            serde_json::from_value(settings).map_err(|_| FailureCode::Unavailable)?,
        ),
    })
}

fn check_outcome(outcome: &str) -> Result<()> {
    Err(match outcome {
        "ok" | "write" | "replay" => return Ok(()),
        "not_found" => FailureCode::NotFound,
        "stale" => FailureCode::StaleGeneration,
        "busy" => FailureCode::Busy,
        "conflict" => FailureCode::IdempotencyConflict,
        "quota" => FailureCode::QuotaExhausted,
        "invalid" => FailureCode::InvalidInput,
        "disabled" => FailureCode::OfferingUnavailable,
        _ => FailureCode::Unavailable,
    }
    .into())
}

impl PostgresStore {
    async fn file_query(
        &self,
        access: FileAccess<'_>,
        action: &str,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>> {
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        let principal = Self::bind_actor(&tx, access.account.actor(), "account.workspaces", None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        let rows = tx
            .query(&tx.prepare_cached(sql).await.map_err(sql_error)?, params)
            .await
            .map_err(sql_error)?;
        // Persist denied requests and failed admission decisions before returning an error.
        tx.commit().await.map_err(sql_error)?;
        let outcome: &str = rows
            .first()
            .map(|r| r.try_get("outcome"))
            .transpose()
            .map_err(sql_error)?
            .unwrap_or("ok");
        if !matches!(action, "check_write" | "check_read") || outcome != "ok" {
            tracing::info!(
                workspace = access.workspace,
                area = access.area,
                request_id = access.request_id,
                principal,
                action,
                outcome,
                "customer file access"
            );
        }
        check_outcome(outcome)?;
        Ok(rows)
    }

    async fn file_access(
        &self,
        access: FileAccess<'_>,
        action: &str,
        id: Option<&str>,
        lease: Option<&str>,
    ) -> Result<Vec<Row>> {
        self.file_query(
            access,
            action,
            "SELECT * FROM public.access_file_object($1,$2,$3,$4,$5,$6)",
            &[
                &access.workspace,
                &access.area,
                &access.request_id,
                &action,
                &id,
                &lease,
            ],
        )
        .await
    }

    async fn one_file(
        &self,
        access: FileAccess<'_>,
        action: &str,
        id: &str,
        lease: Option<&str>,
    ) -> Result<Row> {
        self.file_access(access, action, Some(id), lease)
            .await?
            .pop()
            .ok_or_else(|| FailureCode::Unavailable.into())
    }
}

#[async_trait::async_trait]
impl FileObjectStore for PostgresStore {
    async fn reserve_file(
        &self,
        access: FileAccess<'_>,
        key: &str,
        name: &str,
        size: i64,
        sha256: &str,
    ) -> Result<UploadAdmission> {
        let candidate_id = random_token()?;
        let candidate_lease = random_token()?;
        let row = self
            .file_query(
                access,
                "reserve",
                "SELECT * FROM public.reserve_file_object($1,$2,$3,$4,$5,$6,$7,$8,$9)",
                &[
                    &access.workspace,
                    &access.area,
                    &access.request_id,
                    &key,
                    &name,
                    &size,
                    &sha256,
                    &candidate_id,
                    &candidate_lease,
                ],
            )
            .await?
            .pop()
            .ok_or(FailureCode::Unavailable)?;
        let file = metadata(&row)?;
        match row.try_get::<_, &str>("outcome").map_err(sql_error)? {
            "write" => Ok(UploadAdmission::Write {
                file,
                placement: placement(&row)?,
                lease: row.try_get("lease").map_err(sql_error)?,
            }),
            "replay" => Ok(UploadAdmission::Committed(file)),
            _ => Err(FailureCode::Unavailable.into()),
        }
    }

    async fn check_file_upload(&self, access: FileAccess<'_>, id: &str, lease: &str) -> Result<()> {
        self.one_file(access, "check_write", id, Some(lease))
            .await
            .map(drop)
    }
    async fn commit_file(
        &self,
        access: FileAccess<'_>,
        id: &str,
        lease: &str,
    ) -> Result<FileObject> {
        metadata(&self.one_file(access, "commit", id, Some(lease)).await?)
    }
    async fn abandon_file(&self, access: FileAccess<'_>, id: &str, lease: &str) -> Result<()> {
        self.one_file(access, "abandon", id, Some(lease))
            .await
            .map(drop)
    }
    async fn list_files(
        &self,
        access: FileAccess<'_>,
        page: PageRequest<Option<&str>>,
    ) -> Result<FilePage> {
        let mut rows = self.file_access(access, "list", page.after, None).await?;
        let has_more = rows.len() > page.size();
        rows.truncate(page.size());
        let items: Vec<_> = rows.iter().map(metadata).collect::<Result<_>>()?;
        let next_cursor = if has_more {
            items.last().map(|item| item.id.clone())
        } else {
            None
        };
        Ok(FilePage { items, next_cursor })
    }
    async fn get_file(&self, access: FileAccess<'_>, id: &str) -> Result<FileObject> {
        metadata(&self.one_file(access, "get", id, None).await?)
    }
    async fn read_file(
        &self,
        access: FileAccess<'_>,
        id: &str,
    ) -> Result<(FileObject, FilePlacement)> {
        let row = self.one_file(access, "read", id, None).await?;
        Ok((metadata(&row)?, placement(&row)?))
    }
    async fn check_file_read(&self, access: FileAccess<'_>, id: &str) -> Result<()> {
        self.one_file(access, "check_read", id, None)
            .await
            .map(drop)
    }
    async fn delete_file(&self, access: FileAccess<'_>, id: &str) -> Result<()> {
        self.one_file(access, "delete", id, None).await.map(drop)
    }
}

pub struct PostgresFileCleanup {
    pool: Pool,
}

impl PostgresFileCleanup {
    pub async fn open(dsn: &str) -> anyhow::Result<Self> {
        Ok(Self {
            pool: runtime_pool(dsn, "spitzli_worker").await?,
        })
    }
    async fn settle(&self, claim: &FileCleanup, removed: bool) -> Result<()> {
        let db = self.pool.get().await.map_err(pool_error)?;
        let accepted: bool = db
            .query_one(
                "SELECT public.settle_file_cleanup($1,$2,$3,$4,$5)",
                &[
                    &claim.workspace,
                    &claim.area,
                    &claim.id,
                    &claim.lease,
                    &removed,
                ],
            )
            .await
            .map_err(sql_error)?
            .try_get(0)
            .map_err(sql_error)?;
        tracing::info!(
            workspace = claim.workspace,
            area = claim.area,
            request_id = claim.request_id,
            removed,
            accepted,
            "file cleanup outcome"
        );
        if accepted {
            Ok(())
        } else {
            Err(FailureCode::StaleGeneration.into())
        }
    }
}

#[async_trait::async_trait]
impl FileCleanupStore for PostgresFileCleanup {
    async fn claim_file_cleanup(&self) -> Result<Option<FileCleanup>> {
        let db = self.pool.get().await.map_err(pool_error)?;
        let candidate_lease = random_token()?;
        let row = db
            .query_opt(
                "SELECT * FROM public.claim_file_cleanup($1)",
                &[&candidate_lease],
            )
            .await
            .map_err(sql_error)?;
        row.map(|row| {
            Ok(FileCleanup {
                workspace: row.try_get("workspace").map_err(sql_error)?,
                area: row.try_get("area").map_err(sql_error)?,
                id: row.try_get("id").map_err(sql_error)?,
                placement: placement(&row)?,
                lease: row.try_get("lease").map_err(sql_error)?,
                request_id: row.try_get("request_id").map_err(sql_error)?,
            })
        })
        .transpose()
    }
    async fn finish_file_cleanup(&self, claim: &FileCleanup) -> Result<()> {
        self.settle(claim, true).await
    }
    async fn fail_file_cleanup(&self, claim: &FileCleanup) -> Result<()> {
        self.settle(claim, false).await
    }
}

#[cfg(test)]
mod tests;
