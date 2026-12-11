//! Bounded cache for a single process.

use std::{collections::HashMap, time::Duration};

use cache::{Cache, Error, validate_key, validate_read, validate_write};
use tokio::{sync::Mutex, time::Instant};

const MAX_ENTRIES: usize = 64;

#[derive(Default)]
pub struct MemoryCache(Mutex<HashMap<String, Entry>>);

struct Entry {
    value: Box<[u8]>,
    expires: Instant,
}

#[async_trait::async_trait]
impl Cache for MemoryCache {
    async fn get(&self, key: &str, max_bytes: usize) -> Result<Option<Vec<u8>>, Error> {
        validate_read(key, max_bytes)?;
        let mut entries = self.0.lock().await;
        let Some(entry) = entries.get(key) else {
            return Ok(None);
        };
        if Instant::now() >= entry.expires {
            entries.remove(key);
            return Ok(None);
        }
        if entry.value.len() > max_bytes {
            return Err(Error::ValueTooLarge);
        }
        Ok(Some(entry.value.to_vec()))
    }

    async fn put(&self, key: &str, value: Vec<u8>, ttl: Duration) -> Result<(), Error> {
        let ttl = Duration::from_millis(validate_write(key, value.len(), ttl)?);
        let mut entries = self.0.lock().await;
        let now = Instant::now();
        let expires = now.checked_add(ttl).ok_or(Error::InvalidTtl)?;
        entries.retain(|_, entry| now < entry.expires);
        if entries.len() == MAX_ENTRIES
            && !entries.contains_key(key)
            && let Some(victim) = entries
                .iter()
                .min_by_key(|(_, entry)| entry.expires)
                .map(|(key, _)| key.clone())
        {
            entries.remove(&victim);
        }
        entries.insert(
            key.to_owned(),
            Entry {
                value: value.into_boxed_slice(),
                expires,
            },
        );
        Ok(())
    }

    async fn delete(&self, key: &str) -> Result<(), Error> {
        validate_key(key)?;
        self.0.lock().await.remove(key);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cache::{MAX_TTL, MAX_VALUE_BYTES};

    #[tokio::test(start_paused = true)]
    async fn exposes_expiry_invalidation_and_validation() {
        let cache = MemoryCache::default();
        cache
            .put("a", vec![42, 0], Duration::from_secs(30))
            .await
            .unwrap();
        cache
            .put("b", vec![17], Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(cache.get("a", 2).await, Ok(Some(vec![42, 0])));
        assert_eq!(cache.get("a", 1).await, Err(Error::ValueTooLarge));
        assert_eq!(
            cache.get("a", MAX_VALUE_BYTES + 1).await,
            Err(Error::InvalidValue)
        );
        assert_eq!(cache.get("b", 1).await, Ok(Some(vec![17])));
        tokio::time::advance(Duration::from_secs(5)).await;
        assert_eq!(cache.get("b", 1).await, Ok(None));
        assert_eq!(
            cache
                .put("a", vec![9], MAX_TTL + Duration::from_secs(1))
                .await,
            Err(Error::InvalidTtl)
        );
        assert_eq!(cache.get("a", 2).await, Ok(Some(vec![42, 0])));
        cache.delete("a").await.unwrap();
        cache.delete("a").await.unwrap();
        assert_eq!(cache.get("a", 2).await, Ok(None));
        assert_eq!(cache.delete("\n").await, Err(Error::InvalidKey));
    }

    #[tokio::test(start_paused = true)]
    async fn evicts_the_entry_closest_to_expiring_at_capacity() {
        let cache = MemoryCache::default();
        cache
            .put("early", vec![1], Duration::from_secs(10))
            .await
            .unwrap();
        for index in 1..MAX_ENTRIES {
            cache
                .put(&index.to_string(), vec![1], Duration::from_secs(20))
                .await
                .unwrap();
        }
        cache
            .put("new", vec![2], Duration::from_secs(30))
            .await
            .unwrap();
        assert_eq!(cache.get("early", 1).await, Ok(None));
        assert_eq!(cache.get("new", 1).await, Ok(Some(vec![2])));
        assert_eq!(cache.0.lock().await.len(), MAX_ENTRIES);
    }
}
