//! File placement configuration and provider-independent backend contracts.
#[cfg(feature = "prototype")]
mod backend;
pub mod config;
#[cfg(feature = "prototype")]
pub use backend::*;
