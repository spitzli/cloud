//! Byte cache for reconstructible data.

use std::{fmt, time::Duration};

pub const MAX_KEY_BYTES: usize = 4096;
pub const MAX_VALUE_BYTES: usize = 128 * 1024;
pub const MAX_TTL: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    InvalidKey,
    InvalidValue,
    InvalidTtl,
    ValueTooLarge,
    Integrity,
    Overloaded,
    Timeout,
    Unavailable,
}

impl Error {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidKey => "invalid_key",
            Self::InvalidValue => "invalid_value",
            Self::InvalidTtl => "invalid_ttl",
            Self::ValueTooLarge => "value_too_large",
            Self::Integrity => "integrity",
            Self::Overloaded => "overloaded",
            Self::Timeout => "timeout",
            Self::Unavailable => "unavailable",
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(self.code())
    }
}

impl std::error::Error for Error {}

/// Cache entries are disposable. Timeouts on mutations can leave their outcome unknown.
#[async_trait::async_trait]
pub trait Cache: Send + Sync {
    /// None means absent or expired. Limit backend reads so oversized values
    /// return ValueTooLarge without transferring the full stored value.
    async fn get(&self, key: &str, max_bytes: usize) -> Result<Option<Vec<u8>>, Error>;

    /// Replace the value and its expiration atomically.
    async fn put(&self, key: &str, value: Vec<u8>, ttl: Duration) -> Result<(), Error>;

    /// Remove one key. An already absent key is a successful deletion.
    async fn delete(&self, key: &str) -> Result<(), Error>;
}

pub fn validate_key(key: &str) -> Result<(), Error> {
    if key.is_empty() || key.len() > MAX_KEY_BYTES || key.chars().any(char::is_control) {
        return Err(Error::InvalidKey);
    }
    Ok(())
}

pub fn validate_read(key: &str, max_bytes: usize) -> Result<(), Error> {
    validate_key(key)?;
    if !(1..=MAX_VALUE_BYTES).contains(&max_bytes) {
        return Err(Error::InvalidValue);
    }
    Ok(())
}

/// Normalize the TTL to the backend's millisecond precision.
pub fn validate_write(key: &str, bytes: usize, ttl: Duration) -> Result<u64, Error> {
    validate_key(key)?;
    if bytes == 0 {
        return Err(Error::InvalidValue);
    }
    if bytes > MAX_VALUE_BYTES {
        return Err(Error::ValueTooLarge);
    }
    if !(Duration::from_millis(1)..=MAX_TTL).contains(&ttl) {
        return Err(Error::InvalidTtl);
    }
    Ok(ttl.as_millis() as u64)
}
