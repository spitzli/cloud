use std::{sync::Arc, time::Duration};

use cache::{Cache, Error, validate_read, validate_write};
use hmac::{Hmac, Mac};
use sha2::Sha256;

const TAG_BYTES: usize = 32;

/// Only Core holds the integrity key. Bind records to their physical keys
/// so a cache writer cannot forge or move a signed record to another issuer.
pub(super) struct SignedCache {
    backend: Arc<dyn Cache>,
    mac: Hmac<Sha256>,
}

impl SignedCache {
    pub(super) fn new(backend: Arc<dyn Cache>, key: [u8; 32]) -> Self {
        Self {
            backend,
            mac: Hmac::new_from_slice(&key).expect("valid HMAC key size"),
        }
    }

    fn authenticate(&self, key: &str, data: &[u8]) -> Hmac<Sha256> {
        let mut mac = self.mac.clone();
        mac.update(b"spitzli:oidc:jwks-cache:v1\0");
        mac.update(key.as_bytes());
        mac.update(b"\0");
        mac.update(data);
        mac
    }
}

#[async_trait::async_trait]
impl Cache for SignedCache {
    async fn get(&self, key: &str, max_bytes: usize) -> Result<Option<Vec<u8>>, Error> {
        validate_read(key, max_bytes)?;
        let Some(mut bytes) = self.backend.get(key, max_bytes + TAG_BYTES).await? else {
            return Ok(None);
        };
        let Some((tag, value)) = bytes.split_at_checked(TAG_BYTES) else {
            return Err(Error::Integrity);
        };
        self.authenticate(key, value)
            .verify_slice(tag)
            .map_err(|_| Error::Integrity)?;
        if value.is_empty() || value.len() > max_bytes {
            return Err(Error::Integrity);
        }
        bytes.drain(..TAG_BYTES);
        Ok(Some(bytes))
    }

    async fn put(&self, key: &str, value: Vec<u8>, ttl: Duration) -> Result<(), Error> {
        validate_write(key, value.len(), ttl)?;
        let mut bytes = self
            .authenticate(key, &value)
            .finalize()
            .into_bytes()
            .to_vec();
        bytes.extend(value);
        self.backend.put(key, bytes, ttl).await
    }

    async fn delete(&self, key: &str) -> Result<(), Error> {
        self.backend.delete(key).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use spitzli_memory_cache::MemoryCache;

    #[tokio::test]
    async fn raw_records_cannot_be_forged_moved_or_read_with_another_key() {
        let backend: Arc<dyn Cache> = Arc::new(MemoryCache::default());
        let signed = SignedCache::new(Arc::clone(&backend), [23; 32]);
        let ttl = Duration::from_secs(30);
        signed
            .put("issuer:a", b"key set".to_vec(), ttl)
            .await
            .unwrap();
        assert_eq!(
            signed.get("issuer:a", 64).await,
            Ok(Some(b"key set".to_vec()))
        );
        let mut data = backend.get("issuer:a", 128).await.unwrap().unwrap();
        backend.put("issuer:b", data.clone(), ttl).await.unwrap();
        assert_eq!(signed.get("issuer:b", 64).await, Err(Error::Integrity));
        let other = SignedCache::new(Arc::clone(&backend), [24; 32]);
        assert_eq!(other.get("issuer:a", 64).await, Err(Error::Integrity));
        data[TAG_BYTES] ^= 1;
        backend.put("issuer:a", data, ttl).await.unwrap();
        assert_eq!(signed.get("issuer:a", 64).await, Err(Error::Integrity));
    }
}
