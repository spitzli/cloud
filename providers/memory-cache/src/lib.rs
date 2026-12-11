//! Bounded cache for a single Core process.

use std::{collections::HashMap, time::Duration};

use cache_contract::Cache;
use tokio::{sync::Mutex, time::Instant};

const MAX_ENTRIES: usize = 64;
const MAX_KEY_BYTES: usize = 4096;
const MAX_VALUE_BYTES: usize = 128 * 1024;

#[derive(Default)]
pub struct MemoryCache(Mutex<HashMap<String, Entry>>);

struct Entry {
    value: Vec<u8>,
    expires: Instant,
}

#[async_trait::async_trait]
impl Cache for MemoryCache {
    async fn get(&self, key: &str, max_bytes: usize) -> Option<Vec<u8>> {
        self.0
            .lock()
            .await
            .get(key)
            .filter(|entry| Instant::now() < entry.expires && entry.value.len() <= max_bytes)
            .map(|entry| entry.value.clone())
    }

    async fn put(&self, key: &str, value: Vec<u8>, ttl: Duration) {
        if ttl < Duration::from_millis(1)
            || key.len() > MAX_KEY_BYTES
            || value.is_empty()
            || value.len() > MAX_VALUE_BYTES
        {
            return;
        }
        let now = Instant::now();
        let Some(expires) = now.checked_add(ttl) else {
            return;
        };
        let mut entries = self.0.lock().await;
        entries.retain(|_, entry| now < entry.expires);
        if entries.len() < MAX_ENTRIES || entries.contains_key(key) {
            entries.insert(key.to_owned(), Entry { value, expires });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn values_are_bounded_isolated_and_expire() {
        let cache = MemoryCache::default();
        cache.put("a", vec![42, 0], Duration::from_secs(30)).await;
        cache.put("b", vec![17], Duration::from_secs(5)).await;
        assert_eq!(cache.get("a", 2).await, Some(vec![42, 0]));
        assert_eq!(cache.get("a", 1).await, None);
        assert_eq!(cache.get("b", 1).await, Some(vec![17]));
        tokio::time::advance(Duration::from_secs(5)).await;
        assert_eq!(cache.get("b", 1).await, None);
        assert_eq!(cache.get("a", 2).await, Some(vec![42, 0]));
    }
}
