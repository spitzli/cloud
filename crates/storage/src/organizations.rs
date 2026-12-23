use crate::domain::Result;
use crate::identity::AccountActor;
use crate::pagination::PageRequest;
use crate::workspaces::AccountPage;
use serde::Serialize;

#[derive(Serialize)]
pub struct Organization {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub role: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnedWorkspace {
    pub id: String,
    pub name: String,
    pub personal: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub organization_id: Option<String>,
}

#[derive(Serialize)]
pub struct OrganizationMember {
    pub principal: String,
    pub email: Option<String>,
    pub role: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationInvitation {
    pub id: String,
    pub email: String,
    pub role: String,
    pub expires_at: i64,
    pub status: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedInvitation {
    pub id: String,
    pub token: String,
    pub expires_at: i64,
}

pub struct OrganizationOnboarding<'a> {
    pub saas_plan: Option<&'a str>,
    pub key: &'a str,
    pub name: &'a str,
    pub slug: &'a str,
    pub workspace: &'a str,
    pub project: &'a str,
}

#[derive(Serialize)]
pub struct OnboardedOrganization {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provisioning: Option<String>,
    pub organization: String,
    pub workspace: String,
    pub project: String,
}

/// The verified account's operator invitation: `invited`, `joined` or `started`.
#[derive(Serialize)]
pub struct CustomerSetup {
    pub name: String,
    pub slug: String,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub organization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provisioning: Option<String>,
    /// The caller's current role in the organization (only owners and admins start).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

#[async_trait::async_trait]
pub trait OrganizationStore: Send + Sync {
    /// Whether accounts of this provider organization may use the account API:
    /// the Core links it, or it holds an open or joined customer invitation.
    async fn account_organization_admitted(&self, issuer: &str, external_id: &str) -> Result<bool>;
    async fn customer_setup(&self, actor: &AccountActor) -> Result<CustomerSetup>;
    /// Makes the invited account owner of its new organization once; later
    /// calls only report the state.
    async fn join_customer_invitation(
        &self,
        actor: &AccountActor,
        request_id: &str,
    ) -> Result<CustomerSetup>;
    /// Orders the SaaS setup of the joined organization once; idempotent.
    async fn start_customer_setup(
        &self,
        actor: &AccountActor,
        saas_plan: Option<&str>,
        request_id: &str,
    ) -> Result<CustomerSetup>;
    async fn onboard_organization(
        &self,
        actor: &AccountActor,
        input: OrganizationOnboarding<'_>,
        request_id: &str,
    ) -> Result<OnboardedOrganization>;
    async fn organizations(
        &self,
        actor: &AccountActor,
        page: PageRequest,
    ) -> Result<AccountPage<Organization>>;
    async fn organization(&self, actor: &AccountActor, id: i64) -> Result<Organization>;
    async fn create_organization(
        &self,
        actor: &AccountActor,
        org_name: &str,
        org_slug: &str,
        request_id: &str,
    ) -> Result<Organization>;
    async fn update_organization(
        &self,
        actor: &AccountActor,
        id: i64,
        org_name: Option<&str>,
        org_slug: Option<&str>,
        request_id: &str,
    ) -> Result<Organization>;
    async fn archive_organization(
        &self,
        actor: &AccountActor,
        id: i64,
        request_id: &str,
    ) -> Result<()>;
    async fn create_owned_workspace(
        &self,
        actor: &AccountActor,
        organization: Option<i64>,
        workspace_name: &str,
        request_id: &str,
    ) -> Result<OwnedWorkspace>;
    async fn organization_workspaces(
        &self,
        actor: &AccountActor,
        id: i64,
        page: PageRequest,
    ) -> Result<AccountPage<OwnedWorkspace>>;
    async fn organization_members(
        &self,
        actor: &AccountActor,
        id: i64,
        page: PageRequest,
    ) -> Result<AccountPage<OrganizationMember>>;
    async fn change_organization_member(
        &self,
        actor: &AccountActor,
        id: i64,
        member: i64,
        new_role: Option<&str>,
        request_id: &str,
    ) -> Result<()>;
    async fn organization_invitations(
        &self,
        actor: &AccountActor,
        id: i64,
        page: PageRequest,
    ) -> Result<AccountPage<OrganizationInvitation>>;
    async fn invite_organization_member(
        &self,
        actor: &AccountActor,
        org: i64,
        email: &str,
        as_role: &str,
        request_id: &str,
    ) -> Result<IssuedInvitation>;
    async fn revoke_organization_invitation(
        &self,
        actor: &AccountActor,
        org: i64,
        invitation: i64,
        request_id: &str,
    ) -> Result<()>;
    async fn accept_organization_invitation(
        &self,
        actor: &AccountActor,
        token: &str,
        request_id: &str,
    ) -> Result<Organization>;
}
