//! Kubernetes hosting adapter usable by an embedded worker or the gRPC executable.
mod kubernetes;

pub use kubernetes::Kubernetes;
