//! File placement configuration and provider-independent backend contracts.
pub mod config;
#[cfg(feature = "prototype")]
mod prototype;
#[cfg(feature = "prototype")]
pub use prototype::*;
