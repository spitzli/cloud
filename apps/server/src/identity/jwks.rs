use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use cache_contract::Cache;
use jsonwebtoken::jwk::JwkSet;
use serde::{Deserialize, Serialize};

const TTL: Duration = Duration::from_secs(30);
const MAX_ENTRY_BYTES: usize = 70 * 1024;

pub(crate) struct JwksCache(Arc<dyn Cache>);

#[derive(Deserialize)]
struct Entry {
    issuer: String,
    issued_ms: u64,
    expires_ms: u64,
    keys: JwkSet,
}

#[derive(Serialize)]
struct Record<'a> {
    issuer: &'a str,
    issued_ms: u64,
    expires_ms: u64,
    keys: &'a JwkSet,
}

impl JwksCache {
    pub(crate) fn new(backend: Arc<dyn Cache>) -> Self {
        Self(backend)
    }

    pub(crate) async fn get(&self, issuer: &str) -> Option<Arc<JwkSet>> {
        let data = self.0.get(&key(issuer), MAX_ENTRY_BYTES).await?;
        decode(issuer, &data, now_ms()?)
    }

    pub(crate) async fn put(&self, issuer: &str, keys: &JwkSet) {
        let Some(issued_ms) = now_ms() else {
            return;
        };
        let Some(expires_ms) = issued_ms.checked_add(TTL.as_millis() as u64) else {
            return;
        };
        let Ok(payload) = serde_json::to_vec(&Record {
            issuer,
            issued_ms,
            expires_ms,
            keys,
        }) else {
            return;
        };
        if payload.len() <= MAX_ENTRY_BYTES {
            self.0.put(&key(issuer), payload, TTL).await;
        }
    }
}

fn now_ms() -> Option<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

fn key(issuer: &str) -> String {
    format!("spitzli:oidc:jwks:v1:{issuer}")
}

fn decode(issuer: &str, data: &[u8], now: u64) -> Option<Arc<JwkSet>> {
    if data.len() > MAX_ENTRY_BYTES {
        return None;
    }
    let entry: Entry = serde_json::from_slice(data).ok()?;
    let lifetime = Duration::from_millis(entry.expires_ms.checked_sub(entry.issued_ms)?);
    (entry.issuer == issuer && entry.issued_ms <= now && now < entry.expires_ms && lifetime <= TTL)
        .then(|| Arc::new(entry.keys))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_keys_must_match_issuer_and_freshness() {
        let issuer = "https://issuer.example";
        let keys = JwkSet { keys: Vec::new() };
        let mut entry = Record {
            issuer,
            issued_ms: 10,
            expires_ms: 110,
            keys: &keys,
        };
        let data = serde_json::to_vec(&entry).unwrap();
        assert!(decode(issuer, &data, 11).is_some());
        assert!(decode("https://other.example", &data, 11).is_none());
        assert!(decode(issuer, &data, 9).is_none());
        assert!(decode(issuer, &data, 110).is_none());
        assert!(decode(issuer, b"invalid", 11).is_none());
        assert!(decode(issuer, &vec![b' '; MAX_ENTRY_BYTES + 1], 11).is_none());
        entry.expires_ms = 9;
        assert!(decode(issuer, &serde_json::to_vec(&entry).unwrap(), 11).is_none());
        entry.expires_ms = entry.issued_ms + TTL.as_millis() as u64;
        assert!(decode(issuer, &serde_json::to_vec(&entry).unwrap(), 11).is_some());
        entry.expires_ms = 31_000;
        assert!(decode(issuer, &serde_json::to_vec(&entry).unwrap(), 11).is_none());
    }
}
