//! Best-effort byte cache for reconstructible data.

use std::time::Duration;

/// Keys include a caller-owned namespace. Cache entries are disposable.
#[async_trait::async_trait]
pub trait Cache: Send + Sync {
    /// Return None for misses, expired values, oversized values and unavailable backends.
    /// The backend must bound the bytes it reads to detect an oversized value.
    async fn get(&self, key: &str, max_bytes: usize) -> Option<Vec<u8>>;

    /// Replace a value atomically. Empty values and TTLs below one millisecond are skipped.
    async fn put(&self, key: &str, value: Vec<u8>, ttl: Duration);
}
