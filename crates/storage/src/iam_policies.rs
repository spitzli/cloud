use crate::pagination::PageRequest;
use crate::{
    domain::Result,
    identity::AccountActor,
    workspaces::{AccountPage, WorkspaceProject},
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PolicyScope {
    Organization,
    Workspace,
    Project,
}

impl PolicyScope {
    pub fn from_path(value: &str) -> Option<Self> {
        match value {
            "organizations" => Some(Self::Organization),
            "workspaces" => Some(Self::Workspace),
            "projects" => Some(Self::Project),
            _ => None,
        }
    }

    pub fn path(self) -> &'static str {
        match self {
            Self::Organization => "organizations",
            Self::Workspace => "workspaces",
            Self::Project => "projects",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub enum PolicyEffect {
    Allow,
    Deny,
}

impl PolicyEffect {
    pub fn id(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Deny => "deny",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct PolicyTarget {
    pub scope: PolicyScope,
    pub resource: i64,
    pub effect: PolicyEffect,
}

impl PolicyTarget {
    pub fn etag(self, revision: i64) -> String {
        format!(
            "{}-{}-{}-{revision}",
            self.scope.path(),
            self.resource,
            self.effect.id()
        )
    }

    pub fn revision(self, etag: &str) -> Option<i64> {
        let suffix = etag.rsplit('-').next()?;
        let revision: i64 = suffix.parse().ok()?;
        (revision >= 0 && self.etag(revision) == etag).then_some(revision)
    }
}

#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Binding {
    pub principal: String,
    pub grant: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<IamTag>,
}

#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(deny_unknown_fields)]
pub struct IamTag {
    pub key: String,
    pub value: String,
}

#[derive(Serialize)]
pub struct ProjectTags {
    pub etag: String,
    pub tags: std::collections::BTreeMap<String, String>,
}

#[derive(Serialize)]
pub struct Policy {
    pub etag: String,
    pub bindings: Vec<Binding>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InheritedPolicy {
    pub scope: String,
    pub resource_id: String,
    pub effect: String,
    pub policy: Policy,
}

#[derive(Serialize)]
pub struct CustomIamRole {
    pub id: String,
    pub title: String,
    pub permissions: Vec<String>,
    pub revision: i64,
    pub disabled: bool,
}

pub struct CustomRoleChange {
    pub id: Option<String>,
    pub expected: i64,
    pub title: String,
    pub permissions: Vec<String>,
    pub disabled: bool,
}

#[derive(Serialize)]
pub struct GrantableRole {
    pub id: String,
    pub title: String,
    pub permissions: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionReason {
    Allowed,
    DenyPolicy,
    NoGrant,
    UnsupportedPermission,
}

#[derive(Serialize)]
pub struct PermissionDecision {
    pub permission: String,
    pub allowed: bool,
    pub reason: PermissionReason,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyOptions {
    pub roles: Vec<GrantableRole>,
    pub permissions: Vec<String>,
    pub grantable_permissions: Vec<String>,
}

#[derive(Serialize)]
pub struct IamGroup {
    pub id: String,
    pub name: String,
    pub etag: String,
    pub members: Vec<String>,
}

pub fn group_etag(org: i64, group: i64, revision: i64) -> String {
    format!("groups-{org}-{group}-{revision}")
}

#[derive(Clone, Copy)]
pub struct ServiceAccountProject {
    pub workspace: i64,
    pub service_account: i64,
    pub project: i64,
}

pub const SERVICE_ACCOUNT_READ_AUDIENCE: &str = "spitzli.workload.apps";
pub const SERVICE_ACCOUNT_READ_SCOPE: &str = "apps.read";

pub struct DelegatedProjectBinding {
    pub project: i64,
    pub recipient: i64,
    pub role: String,
    pub expires_at: Option<i64>,
    pub remove: bool,
    pub expected: i64,
}

#[async_trait::async_trait]
pub trait IamPolicyStore: Send + Sync {
    async fn set_project_policy_delegate(
        &self,
        account: &AccountActor,
        project: i64,
        principal: i64,
        expires_at: Option<i64>,
        request_id: &str,
    ) -> Result<()>;

    async fn read_delegated_project_policy(
        &self,
        account: &AccountActor,
        project: i64,
    ) -> Result<Policy>;

    async fn change_delegated_project_binding(
        &self,
        account: &AccountActor,
        binding: DelegatedProjectBinding,
        request_id: &str,
    ) -> Result<Policy>;

    async fn set_service_account_impersonator(
        &self,
        account: &AccountActor,
        target: ServiceAccountProject,
        issuer: i64,
        expires_at: i64,
        enabled: bool,
        request_id: &str,
    ) -> Result<i64>;

    async fn issue_service_account_access(
        &self,
        account: &AccountActor,
        target: ServiceAccountProject,
        digest: &[u8; 32],
        request_id: &str,
    ) -> Result<i64>;

    async fn list_custom_roles(
        &self,
        account: &AccountActor,
        target: PolicyTarget,
    ) -> Result<Vec<CustomIamRole>>;

    async fn write_custom_role(
        &self,
        account: &AccountActor,
        target: PolicyTarget,
        change: CustomRoleChange,
        request_id: &str,
    ) -> Result<CustomIamRole>;

    async fn get_project_tags(&self, account: &AccountActor, project: i64) -> Result<ProjectTags>;

    async fn set_project_tags(
        &self,
        account: &AccountActor,
        project: i64,
        expected: i64,
        tags: std::collections::BTreeMap<String, String>,
        request_id: &str,
    ) -> Result<ProjectTags>;

    async fn create_iam_group(
        &self,
        account: &AccountActor,
        org: i64,
        name: String,
        request_id: &str,
    ) -> Result<IamGroup>;

    async fn list_iam_groups(
        &self,
        account: &AccountActor,
        org: i64,
        page: PageRequest,
    ) -> Result<AccountPage<IamGroup>>;

    async fn set_iam_group_members(
        &self,
        account: &AccountActor,
        org: i64,
        group: i64,
        expected: i64,
        members: Vec<String>,
        request_id: &str,
    ) -> Result<IamGroup>;

    async fn list_iam_projects(
        &self,
        account: &AccountActor,
        page: PageRequest,
    ) -> Result<AccountPage<WorkspaceProject>>;

    async fn inherited_iam_policies(
        &self,
        account: &AccountActor,
        target: PolicyTarget,
    ) -> Result<Vec<InheritedPolicy>>;

    async fn policy_options(
        &self,
        account: &AccountActor,
        target: PolicyTarget,
    ) -> Result<PolicyOptions>;

    async fn get_iam_policy(&self, account: &AccountActor, target: PolicyTarget) -> Result<Policy>;

    async fn set_iam_policy(
        &self,
        account: &AccountActor,
        target: PolicyTarget,
        expected: i64,
        bindings: Vec<Binding>,
        request_id: &str,
    ) -> Result<Policy>;

    async fn explain_iam_permissions(
        &self,
        account: &AccountActor,
        project: i64,
        permissions: Vec<String>,
    ) -> Result<Vec<PermissionDecision>>;

    async fn test_iam_permissions(
        &self,
        account: &AccountActor,
        project: i64,
        permissions: Vec<String>,
    ) -> Result<Vec<String>>;
}
