//! Docker hosting adapter usable by an embedded worker or the gRPC executable.
mod docker;
mod engine;

pub use docker::Docker;
