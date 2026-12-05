//! Prost, tonic and ProtoJSON bindings for the versioned contracts.

// pbjson-build emits redundant formatting borrows with rustc 1.98.
#[allow(clippy::useless_borrows_in_formatting)]
pub mod cloud {
    include!(concat!(env!("OUT_DIR"), "/spitzli.cloud.v1.rs"));
    include!(concat!(env!("OUT_DIR"), "/spitzli.cloud.v1.serde.rs"));
}

#[allow(clippy::useless_borrows_in_formatting)]
pub mod private {
    include!(concat!(env!("OUT_DIR"), "/spitzli.provider.v1.rs"));
    include!(concat!(env!("OUT_DIR"), "/spitzli.provider.v1.serde.rs"));
}

pub struct Binding {
    pub method: Method,
    pub rpc: &'static str,
    pub action: &'static str,
    pub http: &'static str,
    pub path: &'static str,
    pub socket: &'static str,
    pub tool: &'static str,
    pub key: bool,
    pub description: &'static str,
}

include!(concat!(env!("OUT_DIR"), "/bindings.rs"));

pub const DESCRIPTORS: &[u8] = tonic::include_file_descriptor_set!("contracts");

pub mod id;
