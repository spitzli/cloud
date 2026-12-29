use crate::pool_error;
use crate::sql_error;
use deadpool_postgres::Transaction;
use wire::cloud::FailureCode;

use crate::domain::Result;

pub async fn next(tx: &Transaction<'_>) -> Result<i64> {
    let [id] = reserve(tx).await?;
    Ok(id)
}

// Account-level creates reserve the ID before locking its parent hierarchy.
pub(super) async fn next_detached(pool: &deadpool_postgres::Pool) -> Result<i64> {
    let mut connection = pool.get().await.map_err(pool_error)?;
    let tx = connection.transaction().await.map_err(sql_error)?;
    let id = next(&tx).await?;
    tx.commit().await.map_err(sql_error)?;
    Ok(id)
}

pub async fn reserve<const N: usize>(tx: &Transaction<'_>) -> Result<[i64; N]> {
    // Reserve adjacent IDs with one clock write in the owning transaction.
    let count = i32::try_from(N)
        .ok()
        .filter(|count| (1..=4096).contains(count))
        .ok_or(FailureCode::Unavailable)?;
    let statement = tx
        .prepare_cached("SELECT public.reserve_cloud_ids($1)")
        .await
        .map_err(sql_error)?;
    let first = tx
        .query_one(&statement, &[&count])
        .await
        .map_err(sql_error)?
        .try_get::<_, Option<i64>>(0)
        .map_err(sql_error)?
        .ok_or(FailureCode::Unavailable)?;
    Ok(std::array::from_fn(|offset| first + offset as i64))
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
                 sequence = 4090",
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
        assert_eq!(
            reserve::<4>(&tx).await.unwrap_err().code,
            FailureCode::Unavailable
        );
        let last = one.max(two);
        assert_eq!(reserve::<3>(&tx).await?, [last + 1, last + 2, last + 3]);
        tx.commit().await?;
        let tx = connection.transaction().await?;
        assert_eq!(next(&tx).await.unwrap_err().code, FailureCode::Unavailable);
        tx.rollback().await?;
        Ok(())
    }
}
