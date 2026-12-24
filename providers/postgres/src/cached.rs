use deadpool_postgres::GenericClient;
use tokio_postgres::{Error, Row, types::ToSql};

/// Runs a statement from the connection's statement cache. A string passed to
/// `query` is prepared again on each call, which costs an extra round trip.
///
/// Use this on request and polling paths with constant SQL. Name the columns
/// instead of selecting `*`: PostgreSQL rejects a cached plan whose result type changes.
pub(crate) trait Cached {
    async fn query_cached(
        &self,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, Error>;
    async fn query_one_cached(
        &self,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Row, Error>;
    async fn query_opt_cached(
        &self,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Option<Row>, Error>;
    async fn execute_cached(&self, sql: &str, params: &[&(dyn ToSql + Sync)])
    -> Result<u64, Error>;
}

impl<C: GenericClient> Cached for C {
    async fn query_cached(
        &self,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, Error> {
        self.query(&self.prepare_cached(sql).await?, params).await
    }

    async fn query_one_cached(
        &self,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Row, Error> {
        self.query_one(&self.prepare_cached(sql).await?, params)
            .await
    }

    async fn query_opt_cached(
        &self,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Option<Row>, Error> {
        self.query_opt(&self.prepare_cached(sql).await?, params)
            .await
    }

    async fn execute_cached(
        &self,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<u64, Error> {
        self.execute(&self.prepare_cached(sql).await?, params).await
    }
}
