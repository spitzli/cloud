use spitzli_cloud_sdk::{Client, iam as w};
use std::{io::Read, path::PathBuf, time::Duration};

use anyhow::{Context as _, ensure};
use clap::{Args, Subcommand, ValueEnum};
use serde::Serialize;

use crate::{Format, output};

#[derive(Clone, Copy, ValueEnum)]
pub enum Scope {
    Organizations,
    Workspaces,
    Projects,
}

#[derive(Args)]
pub struct Target {
    #[arg(value_enum)]
    scope: Scope,
    #[arg(value_parser = crate::resource_id)]
    id: String,
    /// Manage the resource's Deny policy.
    #[arg(long)]
    deny: bool,
}

impl Target {
    fn resource(self) -> w::Resource {
        let scope = match self.scope {
            Scope::Organizations => w::Scope::Organization,
            Scope::Workspaces => w::Scope::Workspace,
            Scope::Projects => w::Scope::Project,
        };
        w::Resource {
            scope: scope.into(),
            id: self.id,
        }
    }

    fn effect(&self) -> i32 {
        if self.deny {
            w::PolicyEffect::Deny
        } else {
            w::PolicyEffect::Allow
        }
        .into()
    }
}

#[derive(Subcommand)]
pub enum Command {
    /// Read the direct IAM policy and its ETag.
    Get {
        #[command(flatten)]
        target: Target,
    },
    /// Replace the policy using the ETag in a JSON file from get.
    Set {
        #[command(flatten)]
        target: Target,
        file: PathBuf,
    },
    /// List groups and their current membership ETags.
    Groups {
        #[arg(value_parser = crate::resource_id)]
        organization: String,
        #[arg(long, value_parser = crate::resource_id)]
        after: Option<String>,
        #[arg(long, value_parser = clap::value_parser!(u32).range(1..=50))]
        page_size: Option<u32>,
    },
    /// Create a group in an organization.
    CreateGroup {
        #[arg(value_parser = crate::resource_id)]
        organization: String,
        name: String,
    },
    /// Replace members of a group using an ETag and a JSON member list.
    SetGroupMembers {
        #[arg(value_parser = crate::resource_id)]
        organization: String,
        #[arg(value_parser = crate::resource_id)]
        group: String,
        file: PathBuf,
    },
    /// List custom roles defined on this resource.
    Roles {
        #[command(flatten)]
        target: Target,
    },
    /// Create a custom role using a JSON definition.
    CreateRole {
        #[command(flatten)]
        target: Target,
        file: PathBuf,
    },
    /// Update or disable a custom IAM role using a JSON definition and revision.
    UpdateRole {
        #[command(flatten)]
        target: Target,
        role: String,
        file: PathBuf,
    },
    /// Explain the signed-in account's effective project permissions.
    Explain {
        #[arg(value_parser = crate::resource_id)]
        project: String,
        #[arg(required = true, num_args = 1..=32)]
        permissions: Vec<String>,
    },
    /// Read a project's authorization tags and their ETag.
    Tags {
        #[arg(value_parser = crate::resource_id)]
        project: String,
    },
    /// Replace project authorization tags from an ETag-bearing JSON document.
    SetTags {
        #[arg(value_parser = crate::resource_id)]
        project: String,
        file: PathBuf,
    },
    /// Set a project's bounded policy delegate, or revoke by omitting expiry.
    SetDelegate {
        #[arg(value_parser = crate::resource_id)]
        project: String,
        #[arg(value_parser = crate::resource_id)]
        principal: String,
        #[arg(long)]
        expires_at: Option<i64>,
    },
    /// Get the bindings this delegate can manage and their policy ETag.
    DelegatedPolicy {
        #[arg(value_parser = crate::resource_id)]
        project: String,
    },
    /// Make a bounded delegated grant or removal described in JSON.
    ChangeDelegatedBinding { file: PathBuf },
    /// Configure an explicit service account impersonator from JSON.
    SetImpersonator { file: PathBuf },
    /// Issue a short-lived, read-only credential for a service account.
    Impersonate {
        #[arg(value_parser = crate::resource_id)]
        workspace: String,
        #[arg(value_parser = crate::resource_id)]
        service_account: String,
        #[arg(value_parser = crate::resource_id)]
        project: String,
    },
    /// List apps using an impersonation credential.
    ServiceAccountApps {
        #[arg(value_parser = crate::resource_id)]
        project: String,
        #[arg(long,value_parser = crate::resource_id)]
        after: Option<String>,
        #[arg(long, value_parser = clap::value_parser!(u32).range(1..=50))]
        page_size: Option<u32>,
    },
    /// Test the signed-in account's effective project permissions.
    Test {
        #[arg(value_parser = crate::resource_id)]
        project: String,
        #[arg(required = true, num_args = 1..=32)]
        permissions: Vec<String>,
    },
}

#[derive(Serialize)]
#[serde(transparent)]
struct Document(serde_json::Value);
impl output::Human for Document {}

impl Command {
    pub async fn run(
        self,
        endpoint: &str,
        token: &str,
        ca: Option<&[u8]>,
        format: Format,
    ) -> anyhow::Result<()> {
        let client = Client::connect(endpoint, token, ca).await?;
        crate::protocol::check(&crate::protocol::client(ca)?, endpoint).await?;
        let mut rpc = client.iam();
        let timeout = Duration::from_secs(30);
        macro_rules! invoke {
            ($method:ident, $input:expr) => {{
                let request = client.request($input, timeout, None)?;
                let response = rpc.$method(request).await?;
                serde_json::to_value(response.into_inner())?
            }};
        }

        let value = match self {
            Self::Get { target } => invoke!(
                get_iam_policy,
                w::GetIamPolicyRequest {
                    effect: target.effect(),
                    resource: Some(target.resource()),
                }
            ),
            Self::Set { target, file } => invoke!(
                set_iam_policy,
                w::SetIamPolicyRequest {
                    effect: target.effect(),
                    resource: Some(target.resource()),
                    policy: Some(serde_json::from_value(read_document(file)?)?),
                }
            ),
            Self::Groups {
                organization,
                after,
                page_size,
            } => invoke!(
                list_groups,
                w::ListGroupsRequest {
                    organization,
                    page_size,
                    after: after.unwrap_or_default(),
                }
            ),
            Self::CreateGroup { organization, name } => {
                invoke!(create_group, w::CreateGroupRequest { organization, name })
            }
            Self::SetGroupMembers {
                organization,
                group,
                file,
            } => {
                let mut input: w::SetGroupMembersRequest =
                    serde_json::from_value(read_document(file)?)?;
                input.organization = organization;
                input.group = group;
                invoke!(set_group_members, input)
            }
            Self::Roles { target } => {
                ensure!(!target.deny, "--deny is only valid for policy commands");
                invoke!(
                    list_custom_roles,
                    w::ListCustomRolesRequest {
                        resource: Some(target.resource())
                    }
                )
            }
            Self::CreateRole { target, file } => {
                ensure!(!target.deny, "--deny is only valid for policy commands");
                let mut input: w::CreateCustomRoleRequest =
                    serde_json::from_value(read_document(file)?)?;
                input.resource = Some(target.resource());
                invoke!(create_custom_role, input)
            }
            Self::UpdateRole { target, role, file } => {
                ensure!(!target.deny, "--deny is only valid for policy commands");
                let mut input: w::CustomRole = serde_json::from_value(read_document(file)?)?;
                input.id = role;
                invoke!(
                    update_custom_role,
                    w::UpdateCustomRoleRequest {
                        resource: Some(target.resource()),
                        role: Some(input),
                    }
                )
            }
            Self::Explain {
                project,
                permissions,
            } => invoke!(
                explain_iam_access,
                w::ExplainIamAccessRequest {
                    project,
                    permissions
                }
            ),
            Self::Tags { project } => {
                invoke!(get_project_tags, w::GetProjectTagsRequest { project })
            }
            Self::SetTags { project, file } => invoke!(
                set_project_tags,
                w::SetProjectTagsRequest {
                    project,
                    tags: Some(serde_json::from_value(read_document(file)?)?),
                }
            ),
            Self::SetDelegate {
                project,
                principal,
                expires_at,
            } => invoke!(
                set_project_policy_delegate,
                w::SetProjectPolicyDelegateRequest {
                    project,
                    principal,
                    expires_at
                }
            ),
            Self::DelegatedPolicy { project } => invoke!(
                get_delegated_project_policy,
                w::GetDelegatedProjectPolicyRequest { project }
            ),
            Self::ChangeDelegatedBinding { file } => invoke!(
                change_delegated_project_binding,
                serde_json::from_value::<w::ChangeDelegatedProjectBindingRequest>(read_document(
                    file
                )?)?
            ),
            Self::SetImpersonator { file } => invoke!(
                set_service_account_impersonator,
                serde_json::from_value::<w::SetServiceAccountImpersonatorRequest>(read_document(
                    file
                )?)?
            ),
            Self::Impersonate {
                workspace,
                service_account,
                project,
            } => invoke!(
                generate_service_account_access_token,
                w::GenerateServiceAccountAccessTokenRequest {
                    target: Some(w::ServiceAccountProject {
                        workspace,
                        service_account,
                        project
                    }),
                    audience: "spitzli.workload.apps".into(),
                    scopes: vec!["apps.read".into()],
                }
            ),
            Self::ServiceAccountApps {
                project,
                after,
                page_size,
            } => invoke!(
                list_service_account_apps,
                w::ListServiceAccountAppsRequest {
                    project,
                    page_size,
                    after: after.unwrap_or_default()
                }
            ),
            Self::Test {
                project,
                permissions,
            } => invoke!(
                test_iam_permissions,
                w::TestIamPermissionsRequest {
                    project,
                    permissions
                }
            ),
        };
        output::print(format, &Document(value))
    }
}

fn read_document(file: PathBuf) -> anyhow::Result<serde_json::Value> {
    let mut bytes = Vec::new();
    std::fs::File::open(file)?
        .take(8193)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 8192, "IAM policy file exceeds 8192 bytes");
    serde_json::from_slice(&bytes).context("invalid IAM policy JSON")
}
