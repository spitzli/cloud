use crate::cached::Cached as _;
use crate::pool_error;
use crate::sql_error;
pub(super) use spitzli_storage::socket_sessions::*;
use wire::cloud::FailureCode;

use super::PostgresStore;
use crate::{
    domain::{Project, Result},
    identity::Actor,
};

const PENDING_PER_ACTOR: i64 = 8;
const CONNECTIONS_PER_ACTOR: i64 = 8;
const STREAMS_PER_PROJECT: i64 = 16;
const STREAMS_PER_ACTOR_AND_PROJECT: i64 = 8;

#[async_trait::async_trait]
impl SocketSessionStore for PostgresStore {
    async fn issue_socket_ticket(
        &self,
        hash: &[u8; 32],
        origin: &str,
        actor: &Actor,
    ) -> Result<()> {
        let expiry = i64::try_from(actor.expiry).map_err(|_| FailureCode::Unauthenticated)?;
        let mut db = self.pool.get().await.map_err(pool_error)?;
        db.execute_cached(
            "DELETE FROM socket_sessions WHERE ticket_hash IN (
                SELECT ticket_hash FROM socket_sessions WHERE expires_at<=statement_timestamp()
                ORDER BY expires_at LIMIT 64 FOR UPDATE SKIP LOCKED
             )",
            &[],
        )
        .await
        .map_err(sql_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        let principal = Self::bind_actor(&tx, actor, "apps.read", None)
            .await?
            .ok_or(FailureCode::Forbidden)?;
        tx.query_one_cached(
            "SELECT pg_advisory_xact_lock(39405053, hashint8($1))",
            &[&principal],
        )
        .await
        .map_err(sql_error)?;
        let row = tx
            .query_one_cached(
                "SELECT count(*) FROM socket_sessions
                 WHERE principal=$1 AND NOT connected AND expires_at>statement_timestamp()",
                &[&principal],
            )
            .await
            .map_err(sql_error)?;
        if row.try_get::<_, i64>(0).map_err(sql_error)? >= PENDING_PER_ACTOR {
            return Err(FailureCode::Unavailable.into());
        }
        tx.execute_cached(
            "INSERT INTO socket_sessions (ticket_hash,origin,principal,issuer,subject,token_expiry,expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,statement_timestamp()+interval '30 seconds')",
            &[&&hash[..], &origin, &principal, &actor.issuer, &actor.subject, &expiry],
        ).await.map_err(sql_error)?;
        tx.commit().await.map_err(sql_error)?;
        Ok(())
    }

    async fn redeem_socket_ticket(&self, hash: &[u8; 32], origin: &str) -> Result<Actor> {
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        let row = tx.query_opt_cached(
            "SELECT issuer,subject,token_expiry,principal FROM socket_sessions
             WHERE ticket_hash=$1 AND origin=$2 AND NOT connected AND expires_at>statement_timestamp()",
            &[&&hash[..], &origin],
        ).await.map_err(sql_error)?.ok_or(FailureCode::Unauthenticated)?;
        let actor = Actor {
            issuer: row.try_get(0).map_err(sql_error)?,
            subject: row.try_get(1).map_err(sql_error)?,
            expiry: u64::try_from(row.try_get::<_, i64>(2).map_err(sql_error)?)
                .map_err(|_| FailureCode::Unauthenticated)?,
            scopes: None,
            mcp_token_hash: None,
        };
        let principal: i64 = row.try_get(3).map_err(sql_error)?;
        if Self::bind_actor(&tx, &actor, "apps.read", None).await? != Some(principal) {
            return Err(FailureCode::Unauthenticated.into());
        }
        tx.query_one_cached(
            "SELECT pg_advisory_xact_lock(39405053, hashint8($1))",
            &[&principal],
        )
        .await
        .map_err(sql_error)?;
        let changed = tx.execute_cached(
            "UPDATE socket_sessions SET connected=true, expires_at=statement_timestamp()+interval '30 seconds'
             WHERE ticket_hash=$1 AND NOT connected AND expires_at>statement_timestamp()
               AND (SELECT count(*) FROM socket_sessions
                    WHERE principal=$2 AND connected AND expires_at>statement_timestamp()) < $3",
            &[&&hash[..], &principal, &CONNECTIONS_PER_ACTOR],
        ).await.map_err(sql_error)?;
        if changed != 1 {
            let pending = tx
                .query_opt_cached(
                    "SELECT 1 FROM socket_sessions WHERE ticket_hash=$1 AND NOT connected
                 AND expires_at>statement_timestamp()",
                    &[&&hash[..]],
                )
                .await
                .map_err(sql_error)?
                .is_some();
            return Err(if pending {
                FailureCode::Busy
            } else {
                FailureCode::Unauthenticated
            }
            .into());
        }
        tx.commit().await.map_err(sql_error)?;
        Ok(actor)
    }

    async fn renew_socket_session(&self, hash: &[u8; 32]) -> Result<()> {
        let changed = self
            .pool
            .get()
            .await
            .map_err(pool_error)?
            .execute_cached(
                "UPDATE socket_sessions SET expires_at=clock_timestamp()+interval '30 seconds'
             WHERE ticket_hash=$1 AND connected AND expires_at>clock_timestamp()",
                &[&&hash[..]],
            )
            .await
            .map_err(sql_error)?;
        if changed == 1 {
            Ok(())
        } else {
            Err(FailureCode::Unauthenticated.into())
        }
    }

    async fn close_socket_session(&self, hash: &[u8; 32]) -> Result<()> {
        self.pool
            .get()
            .await
            .map_err(pool_error)?
            .execute_cached(
                "DELETE FROM socket_sessions WHERE ticket_hash=$1 AND connected",
                &[&&hash[..]],
            )
            .await
            .map_err(sql_error)?;
        Ok(())
    }

    async fn set_socket_stream(
        &self,
        hash: &[u8; 32],
        slot: StreamSlot,
        project: Option<Project>,
    ) -> Result<()> {
        let mut db = self.pool.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        if let Some(project) = project {
            tx.query_one_cached(
                "SELECT pg_advisory_xact_lock(39405054, hashint8($1))",
                &[&project.0],
            )
            .await
            .map_err(sql_error)?;
            let occupied = tx.query_one_cached(
                "SELECT count(*), count(*) FILTER (
                    WHERE principal=(SELECT principal FROM socket_sessions WHERE ticket_hash=$2)
                 ) FROM (
                    SELECT principal FROM socket_sessions WHERE watch_project=$1 AND expires_at>statement_timestamp()
                    UNION ALL
                    SELECT principal FROM socket_sessions WHERE follow_project=$1 AND expires_at>statement_timestamp()
                 ) AS streams",
                &[&project.0, &&hash[..]],
            ).await.map_err(sql_error)?;
            if occupied.try_get::<_, i64>(0).map_err(sql_error)? >= STREAMS_PER_PROJECT
                || occupied.try_get::<_, i64>(1).map_err(sql_error)?
                    >= STREAMS_PER_ACTOR_AND_PROJECT
            {
                return Err(FailureCode::Busy.into());
            }
        }
        let sql = match slot {
            StreamSlot::Watch => {
                "UPDATE socket_sessions SET watch_project=$2
                WHERE ticket_hash=$1 AND connected AND expires_at>statement_timestamp()"
            }
            StreamSlot::Logs => {
                "UPDATE socket_sessions SET follow_project=$2
                WHERE ticket_hash=$1 AND connected AND expires_at>statement_timestamp()"
            }
        };
        if tx
            .execute_cached(sql, &[&&hash[..], &project.map(|project| project.0)])
            .await
            .map_err(sql_error)?
            != 1
        {
            return Err(FailureCode::Unauthenticated.into());
        }
        tx.commit().await.map_err(sql_error)?;
        Ok(())
    }
}
