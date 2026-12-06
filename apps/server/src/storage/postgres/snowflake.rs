use tokio_postgres::Transaction;
use wire::cloud::FailureCode;

use crate::domain::{Error, Result};

const EPOCH: u64 = 1_767_225_600_000; // 2026-01-01 UTC
const TIMESTAMP_BITS: u32 = 41;

pub async fn next(tx: &Transaction<'_>) -> Result<i64> {
    // All Core replicas share this clock and commit IDs with their owning records.
    let row = tx
        .query_opt(
            "WITH wall AS (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms)
             UPDATE cloud_id_clock SET
               last_ms = CASE WHEN wall.ms > last_ms THEN wall.ms ELSE last_ms END,
               sequence = CASE WHEN wall.ms > last_ms THEN 0 ELSE sequence + 1 END
             FROM wall WHERE slot AND (wall.ms > last_ms OR sequence < 4095)
             RETURNING last_ms, sequence",
            &[],
        )
        .await?
        .ok_or(FailureCode::Unavailable)?;
    let timestamp =
        u64::try_from(row.try_get::<_, i64>("last_ms")?).map_err(|_| FailureCode::Unavailable)?;
    let sequence =
        u64::try_from(row.try_get::<_, i32>("sequence")?).map_err(|_| FailureCode::Unavailable)?;
    pack(timestamp, sequence)
}

fn pack(timestamp: u64, sequence: u64) -> Result<i64> {
    if !matches!(timestamp.checked_sub(EPOCH), Some(elapsed) if elapsed < (1 << TIMESTAMP_BITS)) {
        return Err(FailureCode::Unavailable.into());
    }
    let id = maylily::Options {
        time_base: EPOCH,
        radix: 10,
        machine_id: 0,
        machine_bits: 5,
        generator_id: 0,
        generator_bits: 5,
        sequence_bits: 12,
    }
    .pack_at(timestamp, sequence)
    .map_err(|_| Error::from(FailureCode::Unavailable))?;
    i64::try_from(id)
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(|| FailureCode::Unavailable.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snowflake_layout_is_positive_and_bounded() {
        assert_eq!(pack(EPOCH + 1, 0).unwrap(), 4_194_304);
        assert_eq!(pack(EPOCH + 1, 1).unwrap(), 4_194_305);
        assert!(pack(EPOCH, 0).is_err());
        assert!(pack(EPOCH - 1, 2).is_err());
        assert!(pack(EPOCH + (1 << TIMESTAMP_BITS), 0).is_err());
        assert!(pack(EPOCH + 1, 4096).is_err());
    }
}

#[cfg(test)]
mod database_tests {
    use super::super::PostgresStore;
    use super::*;

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn concurrent_generators_share_the_clock_and_preserve_it_on_restart() -> anyhow::Result<()>
    {
        let dsn = std::env::var("CLOUD_CLOCK_DSN")?;
        let first = PostgresStore::open_admin(&dsn).await?;
        let second = PostgresStore::open_admin(&dsn).await?;
        let connection = first.pool.get().await?;
        connection
            .batch_execute(
                "UPDATE cloud_id_clock
             SET last_ms = floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + 60000,
                 sequence = 4093",
            )
            .await?;

        async fn allocate(store: &PostgresStore) -> anyhow::Result<i64> {
            let mut connection = store.pool.get().await?;
            let tx = connection.transaction().await?;
            let id = next(&tx).await?;
            tx.commit().await?;
            Ok(id)
        }

        let (one, two) = tokio::try_join!(allocate(&first), allocate(&second))?;
        assert_eq!(one.abs_diff(two), 1);
        let restarted = PostgresStore::open_admin(&dsn).await?;
        let mut connection = restarted.pool.get().await?;
        let tx = connection.transaction().await?;
        assert_eq!(next(&tx).await.unwrap_err().code, FailureCode::Unavailable);
        tx.rollback().await?;
        Ok(())
    }
}
