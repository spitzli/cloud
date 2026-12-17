//! Loopback identity plugin for customer invitation evidence. Each customer
//! provisioning key maps to one organization and account; the first call for an
//! email starting with `flaky` fails, so evidence can retry with the same key;
//! an email starting with `slow` creates its organization only after three
//! seconds, so evidence can revoke while the call runs. Removal reports
//! `removed` only for an organization that exists.
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
};

use provider::identity::{CONTRACT, Call, Error, Grpc, Provider};
use wire::identity::{
    Capabilities, DescribeRequest, Description, InviteOrganizationAccountRequest,
    OrganizationAccountInvitation, OrganizationAccountInvitationSupport,
    OrganizationAccountRemoval, RemoveOrganizationAccountRequest,
};

/// Core's key space for customer invitations.
const PREFIX: &str = "organization-invite-customer-";

#[derive(Clone)]
struct Invitations {
    issuer: String,
    failed: Arc<Mutex<HashSet<String>>>,
    organizations: Arc<Mutex<HashSet<String>>>,
}

impl Provider for Invitations {
    fn describe(&self) -> Call<'_, Description> {
        Box::pin(async {
            Ok(Description {
                contract: CONTRACT.into(),
                name: "fixture-identity".into(),
                oidc_issuer: self.issuer.clone(),
                capabilities: Some(Capabilities {
                    authentication: true,
                    organizations: true,
                    organization_provisioning: true,
                    ..Default::default()
                }),
            })
        })
    }

    fn check_organization_account_invitations(
        &self,
        _: DescribeRequest,
    ) -> Call<'_, OrganizationAccountInvitationSupport> {
        Box::pin(async { Ok(OrganizationAccountInvitationSupport {}) })
    }

    fn invite_organization_account(
        &self,
        input: InviteOrganizationAccountRequest,
    ) -> Call<'_, OrganizationAccountInvitation> {
        Box::pin(async move {
            let key = input
                .provisioning_key
                .strip_prefix(PREFIX)
                .ok_or(Error::Invalid)?
                .to_owned();
            let first = self
                .failed
                .lock()
                .map_err(|_| Error::Unavailable)?
                .insert(key.clone());
            if first && input.email.starts_with("flaky") {
                return Err(Error::Unavailable);
            }
            if input.email.starts_with("slow") {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            }
            self.organizations
                .lock()
                .map_err(|_| Error::Unavailable)?
                .insert(key.clone());
            Ok(OrganizationAccountInvitation {
                external_organization_id: format!("org-{key}"),
                subject: format!("invited-{key}"),
            })
        })
    }

    fn remove_organization_account(
        &self,
        input: RemoveOrganizationAccountRequest,
    ) -> Call<'_, OrganizationAccountRemoval> {
        Box::pin(async move {
            let key = input
                .provisioning_key
                .strip_prefix(PREFIX)
                .ok_or(Error::Invalid)?
                .to_owned();
            let removed = self
                .organizations
                .lock()
                .map_err(|_| Error::Unavailable)?
                .remove(&key);
            Ok(OrganizationAccountRemoval {
                external_organization_id: format!("org-{key}"),
                removed,
            })
        })
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let address: std::net::SocketAddr = std::env::var("PROVIDER_LISTEN")?.parse()?;
    anyhow::ensure!(
        address.ip().is_loopback(),
        "bind the fixture to a loopback IP"
    );
    let grpc = Grpc::new(
        Invitations {
            issuer: std::env::var("PROVIDER_ISSUER")?,
            failed: Arc::default(),
            organizations: Arc::default(),
        },
        &std::env::var("PROVIDER_TOKEN")?,
    )?;
    tonic::transport::Server::builder()
        .add_service(grpc.into_service())
        .serve(address)
        .await?;
    Ok(())
}
