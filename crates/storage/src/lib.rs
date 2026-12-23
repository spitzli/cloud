//! Durable control-plane storage contracts. Implementations own authorization, transactions and lease fencing.
use spitzli_domain::{self as domain, identity};
pub mod builds;
pub mod github_reporting;
mod port;
pub use port::*;
pub mod app_builds;
pub mod app_domains;
pub mod build_logs;
pub mod domain_routes;
pub mod extensions;
pub mod file_areas;
pub mod file_objects;
pub mod github_console;
pub mod github_reports;
pub mod health;
pub mod iam_policies;
pub mod identity_organizations;
pub mod installation_config;
pub mod instances;
pub mod mcp_delegations;
pub mod organizations;
pub mod pagination;
pub mod plugin_events;
pub mod project_iam;
pub mod socket_sessions;
pub mod transfers;
pub mod workload_exchange;
pub mod workload_identity;
pub mod workload_logs;
pub mod workspace_members;
pub mod workspace_roles;
pub mod workspaces;

/// Persistence required by the workspace account routes.
pub trait AccountStore:
    workspaces::WorkspaceStore
    + workspace_members::WorkspaceMemberStore
    + workspace_roles::WorkspaceRoleStore
    + organizations::OrganizationStore
    + instances::InstanceStore
    + project_iam::ProjectIamStore
    + iam_policies::IamPolicyStore
    + transfers::TransferStore
    + workload_identity::WorkloadIdentityStore
    + workload_exchange::WorkloadExchangeStore
{
}
pub trait LogAccessStore:
    workload_logs::WorkloadLogStore + socket_sessions::SocketSessionStore
{
}
/// API composition boundary. Worker, reporter and installation credentials have separate ports.
pub trait CoreStore:
    AccountStore
    + ControlStore
    + LogAccessStore
    + app_builds::BuildStore
    + app_domains::AppDomainStore
    + build_logs::BuildLogStore
    + extensions::ExtensionStore
    + file_areas::FileAreaStore
    + file_objects::FileObjectStore
    + github_console::GithubConsoleStore
    + health::HealthStore
    + mcp_delegations::DelegationStore
{
}
pub trait InstallationStore:
    installation_config::SettingsStore
    + identity_organizations::IdentityOrganizationStore
    + instances::OfferingStore
{
}
