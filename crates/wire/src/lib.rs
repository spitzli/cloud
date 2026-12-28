//! Prost, tonic and ProtoJSON bindings for the versioned contracts.

// pbjson-build emits redundant formatting borrows with rustc 1.98.
#[allow(clippy::useless_borrows_in_formatting)]
pub mod cloud {
    include!(concat!(env!("OUT_DIR"), "/spitzli.cloud.v1.rs"));
    include!(concat!(env!("OUT_DIR"), "/spitzli.cloud.v1.serde.rs"));
}

pub mod iam {
    tonic::include_proto!("spitzli.iam.v1");
}

#[allow(clippy::useless_borrows_in_formatting)]
pub mod hosting {
    include!(concat!(env!("OUT_DIR"), "/spitzli.provider.hosting.v1.rs"));
    include!(concat!(
        env!("OUT_DIR"),
        "/spitzli.provider.hosting.v1.serde.rs"
    ));
}

mod identity_generated {
    include!(concat!(env!("OUT_DIR"), "/identity_modules.rs"));
}

pub mod identity {
    pub use super::identity_generated::spitzli::provider::identity::v1::*;
}

pub mod provider_common {
    pub use super::identity_generated::spitzli::provider::common::v1::*;
}

mod plugin_generated {
    include!(concat!(env!("OUT_DIR"), "/plugin_modules.rs"));
}

/// Private typed adapters under providers::<kind>::v1. The existing
/// single-provider aliases remain available for current plugin authors.
pub use plugin_generated::spitzli::provider as providers;

/// Private plugins and providers, separate from the public Cloud catalog.
pub const PLUGIN_DESCRIPTORS: &[u8] = tonic::include_file_descriptor_set!("plugin_contracts");

pub mod queue {
    pub use super::plugin_generated::spitzli::provider::queue::v1::*;
}

pub mod vm {
    pub use super::plugin_generated::spitzli::provider::vm::v1::*;
}

pub mod cluster {
    pub use super::plugin_generated::spitzli::provider::cluster::v1::*;
}

pub mod dns {
    pub use super::plugin_generated::spitzli::provider::dns::v1::*;
}

pub mod bucket {
    pub use super::plugin_generated::spitzli::provider::bucket::v1::*;
}

pub mod plugin_control {
    pub use super::plugin_generated::spitzli::plugin::control::v1::*;
}

pub mod plugin_events {
    pub use super::plugin_control::{Scope, scope};
    pub use super::plugin_generated::spitzli::plugin::events::v1::*;
}

pub const IDENTITY_DESCRIPTORS: &[u8] = tonic::include_file_descriptor_set!("identity_provider");

pub struct Binding {
    pub method: Method,
    pub rpc: &'static str,
    pub action: &'static str,
    pub http: &'static str,
    pub path: &'static str,
    pub http_body: bool,
    pub socket: &'static str,
    pub tool: &'static str,
    pub key: bool,
    pub description: &'static str,
}

include!(concat!(env!("OUT_DIR"), "/bindings.rs"));

pub const DESCRIPTORS: &[u8] = tonic::include_file_descriptor_set!("contracts");

pub mod id;
