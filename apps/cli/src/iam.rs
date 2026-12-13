use std::{io::Read, path::PathBuf};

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
    fn resource_path(&self) -> String {
        let scope = match self.scope {
            Scope::Organizations => "organizations",
            Scope::Workspaces => "workspaces",
            Scope::Projects => "projects",
        };
        format!("/v1/account/{scope}/{}", self.id)
    }

    fn path(&self) -> String {
        let policy = if self.deny {
            "iam-deny-policy"
        } else {
            "iam-policy"
        };
        format!("{}/{policy}", self.resource_path())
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
        let origin = spitzli_cloud_sdk::origin(endpoint)?;
        spitzli_cloud_sdk::Client::bearer(token)?;
        let mut builder = reqwest::Client::builder()
            .connect_timeout(spitzli_cloud_sdk::CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none());
        if let Some(pem) = ca {
            ensure!(origin.scheme() == "https", "--ca-file requires HTTPS");
            builder = builder.add_root_certificate(reqwest::Certificate::from_pem(pem)?);
        }
        let client = builder.build()?;
        let request = match self {
            Self::Get { target } => client.get(origin.join(&target.path())?),
            Self::Set { target, file } => {
                let policy = read_document(file)?;
                client.put(origin.join(&target.path())?).json(&policy)
            }
            Self::Groups {
                organization,
                after,
            } => {
                let mut url = origin.join(&format!(
                    "/v1/account/organizations/{organization}/iam-groups"
                ))?;
                if let Some(after) = after {
                    url.query_pairs_mut().append_pair("after", &after);
                }
                client.get(url)
            }
            Self::CreateGroup { organization, name } => client
                .post(origin.join(&format!(
                    "/v1/account/organizations/{organization}/iam-groups"
                ))?)
                .json(&serde_json::json!({"name":name})),
            Self::SetGroupMembers {
                organization,
                group,
                file,
            } => client
                .put(origin.join(&format!(
                    "/v1/account/organizations/{organization}/iam-groups/{group}"
                ))?)
                .json(&read_document(file)?),
            Self::Roles { target } => {
                ensure!(!target.deny, "--deny is only valid for policy commands");
                client.get(origin.join(&format!("{}/iam-roles", target.resource_path()))?)
            }
            Self::CreateRole { target, file } => {
                ensure!(!target.deny, "--deny is only valid for policy commands");
                client
                    .post(origin.join(&format!("{}/iam-roles", target.resource_path()))?)
                    .json(&read_document(file)?)
            }
            Self::UpdateRole { target, role, file } => {
                ensure!(!target.deny, "--deny is only valid for policy commands");
                let id = role
                    .strip_prefix("custom.")
                    .context("expected a custom role ID")?;
                let id = crate::resource_id(id).map_err(anyhow::Error::msg)?;
                client
                    .put(
                        origin
                            .join(&format!("{}/iam-roles/custom.{id}", target.resource_path()))?,
                    )
                    .json(&read_document(file)?)
            }
            Self::Explain {
                project,
                permissions,
            } => client
                .post(origin.join(&format!(
                    "/v1/account/projects/{project}/explain-iam-access"
                ))?)
                .json(&serde_json::json!({"permissions":permissions})),
            Self::Tags { project } => {
                client.get(origin.join(&format!("/v1/account/projects/{project}/iam-tags"))?)
            }
            Self::SetTags { project, file } => client
                .put(origin.join(&format!("/v1/account/projects/{project}/iam-tags"))?)
                .json(&read_document(file)?),
            Self::Test {
                project,
                permissions,
            } => client
                .post(origin.join(&format!(
                    "/v1/account/projects/{project}/test-iam-permissions"
                ))?)
                .json(&serde_json::json!({"permissions":permissions})),
        };
        let mut response = request.bearer_auth(token).send().await?;
        let status = response.status();
        if !status.is_success() {
            let id = response
                .headers()
                .get("x-request-id")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("unknown");
            anyhow::bail!(
                "IAM API returned HTTP {} (request ID {})",
                status.as_u16(),
                output::clean(id)
            );
        }
        let mut response_bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(
                response_bytes.len() + chunk.len() <= 128 * 1024,
                "IAM response exceeds size limit"
            );
            response_bytes.extend_from_slice(&chunk);
        }
        output::print(format, &Document(serde_json::from_slice(&response_bytes)?))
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
