use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use deadpool_postgres::Pool;
use maylily::{Maylily, Options};
use tokio::sync::Mutex;
use wire::cloud::FailureCode;

use super::{domain::Result, open_pool, pool_error, sql_error};

const EPOCH: u64 = 1_767_225_600_000;
const LIMIT: u64 = EPOCH + (1 << 41);

struct Window {
    generator: Maylily,
    start: u64,
    end: u64,
    origin: Instant,
}

impl Window {
    fn new(slot: i32, start: u64, end: u64, origin: Instant) -> Result<Self> {
        if !(1..=1023).contains(&slot) || start < EPOCH || start >= end || end > LIMIT {
            return Err(FailureCode::Unavailable.into());
        }
        let generator = Maylily::new(Options {
            time_base: EPOCH,
            machine_id: (slot >> 5) as u64,
            machine_bits: 5,
            generator_id: (slot & 31) as u64,
            generator_bits: 5,
            sequence_bits: 12,
            radix: 10,
        })
        .map_err(|_| FailureCode::Unavailable)?;
        Ok(Self {
            generator,
            start,
            end,
            origin,
        })
    }

    fn timestamp(&self) -> u64 {
        self.start
            .saturating_add(self.origin.elapsed().as_millis() as u64)
    }

    fn batch<const N: usize>(&mut self, ms: u64) -> Result<[i64; N]> {
        if !(self.start..self.end).contains(&ms) || !(1..=4096).contains(&N) {
            return Err(FailureCode::Unavailable.into());
        }
        let first = self
            .generator
            .reserve_at(ms, N as u64)
            .map_err(|_| FailureCode::Unavailable)?;
        let first = i64::try_from(first).map_err(|_| FailureCode::Unavailable)?;
        Ok(std::array::from_fn(|i| first + i as i64))
    }
}

/// Clones of one store share the same generator. Independent stores, even
/// in one process, receive disjoint windows from the writable primary.
#[derive(Clone)]
pub(super) struct Ids {
    current: Arc<Mutex<Option<Window>>>,
    grants: Pool,
}

impl Ids {
    pub(super) fn new(dsn: &str) -> anyhow::Result<Self> {
        // Never wait on the business pool while already holding its last client.
        let grants = open_pool(dsn)?;
        grants.resize(1);
        Ok(Self {
            current: Arc::default(),
            grants,
        })
    }

    async fn claim(&self) -> Result<Window> {
        let mut db = self.grants.get().await.map_err(pool_error)?;
        let tx = db.transaction().await.map_err(sql_error)?;
        tx.batch_execute("SET LOCAL synchronous_commit=on")
            .await
            .map_err(sql_error)?;
        let origin = Instant::now();
        let row = tx
            .query_opt("SELECT * FROM public.claim_maylily_window()", &[])
            .await
            .map_err(sql_error)?
            .ok_or(FailureCode::Unavailable)?;
        // A cancelled or unacknowledged commit only wastes a window.
        tx.commit().await.map_err(sql_error)?;
        let ms = |i: usize| {
            row.try_get::<_, i64>(i)
                .map_err(sql_error)
                .and_then(|v| u64::try_from(v).map_err(|_| FailureCode::Unavailable.into()))
        };
        Window::new(row.try_get(0).map_err(sql_error)?, ms(1)?, ms(2)?, origin)
    }

    pub(super) async fn next(&self) -> Result<i64> {
        Ok(self.reserve::<1>().await?[0])
    }

    pub(super) async fn reserve<const N: usize>(&self) -> Result<[i64; N]> {
        let mut current = self.current.lock().await;
        if current.as_ref().is_none_or(|w| w.timestamp() >= w.end) {
            *current = Some(
                tokio::time::timeout(Duration::from_secs(3), self.claim())
                    .await
                    .map_err(|_| FailureCode::Unavailable)??,
            );
        }
        let window = current.as_mut().ok_or(FailureCode::Unavailable)?;
        window.batch(window.timestamp())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn layout_boundaries_and_atomic_batches() -> anyhow::Result<()> {
        let start = EPOCH + 100;
        let mut w = Window::new(33, start, start + 5, Instant::now())?;
        let [first, second] = w.batch(start)?;
        assert_eq!(first, (100 << 22) | (33 << 12));
        assert_eq!(second, first + 1);
        assert!(w.batch::<4095>(start).is_err());
        assert_eq!(w.batch::<1>(start)?, [second + 1]);
        assert_eq!(w.batch::<4096>(start + 1)?[4095] & 4095, 4095);
        assert!(w.batch::<1>(start + 1).is_err());
        assert!(w.batch::<1>(start).is_err());
        assert!(w.batch::<1>(start + 5).is_err());
        assert!(Window::new(0, start, start + 1, Instant::now()).is_err());
        let mut last = Window::new(1023, LIMIT - 1, LIMIT, Instant::now())?;
        assert_eq!(last.batch::<4096>(LIMIT - 1)?[4095], i64::MAX);
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn replicas_restart_rollback_and_loss_of_coordinator() -> anyhow::Result<()> {
        let dsn = std::env::var("CLOUD_CLOCK_DSN")?;
        let store = super::super::PostgresStore::open_admin(&dsn)
            .await?
            .with_pool_size(1);
        let mut db = store.pool.get().await?;
        let tx = db.transaction().await?;
        let other = Ids::new(&dsn)?;
        let (a, b) = tokio::try_join!(store.ids.next(), other.next())?;
        assert_ne!((a >> 12) & 1023, (b >> 12) & 1023);
        tx.rollback().await?;
        let restart = Ids::new(&dsn)?;
        let c = restart.next().await?;
        let mut seen = HashSet::from([a, b, c]);
        assert_eq!(seen.len(), 3);
        // No DB access on the hot path, even with no grant connection.
        store.ids.grants.close();
        other.grants.close();
        for _ in 0..512 {
            let (left, right) = tokio::try_join!(store.ids.reserve::<3>(), other.reserve::<3>())?;
            for id in left.into_iter().chain(right) {
                assert!(seen.insert(id));
            }
        }
        store.ids.current.lock().await.as_mut().unwrap().origin -= Duration::from_secs(31);
        assert_eq!(
            store.ids.next().await.unwrap_err().code,
            FailureCode::Unavailable
        );
        // A locked coordinator cannot make us reuse a previous range.
        let tx = db.transaction().await?;
        tx.batch_execute("SELECT slot FROM maylily_slots FOR UPDATE")
            .await?;
        assert_eq!(
            Ids::new(&dsn)?.next().await.unwrap_err().code,
            FailureCode::Unavailable
        );
        tx.rollback().await?;
        // Simulate expiry without waiting for wall time. The previous grant
        // remains durable, so retry must receive a new identity.
        restart.current.lock().await.as_mut().unwrap().origin -= Duration::from_secs(31);
        let fresh = restart.next().await?;
        assert_ne!((fresh >> 12) & 1023, (c >> 12) & 1023);
        assert!(seen.insert(fresh));
        Ok(())
    }
}
