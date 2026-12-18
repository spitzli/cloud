//! Loopback identity plugin for customer invitation evidence, modelled on the
//! ZITADEL plugin (4a611682). Each customer provisioning key maps to one
//! organization and account. It advertises `removal_guard` unless the file
//! `unguarded` exists in `PROVIDER_CONTROL_DIR` (an older plugin). Removal
//! answers `removed: false` when no organization is visible under the key
//! (never created, or not yet visible), refuses with `ForeignAccount` while
//! another account is in the organization (always), and with `VerifiedAccount`
//! while the invitee verified its email unless the request allows verified
//! accounts. The invited email selects behaviour:
//! - `flaky…`: the first invitation is refused (nothing created);
//! - `uncertain…`: the first invitation creates everything but answers uncertain;
//! - `conflict…`: the first invitation creates everything but answers conflict;
//! - `slow…`: the invitation takes three seconds;
//! - `stuck…`: the first removal deletes the organization but answers uncertain,
//!   the second cannot read the accounts (unavailable, nothing written);
//! - containing `lagging`: the first removal after the organization exists does not see it;
//! - containing `verified`: the account has verified its email;
//! - containing `foreign`: another account joined the organization while the
//!   file `foreign-accounts` exists in `PROVIDER_CONTROL_DIR` (removing the
//!   file is the manual resolution at the provider).
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

use provider::identity::{CONTRACT, Call, Error, Grpc, Provider};
use wire::identity::{
    AccountRef, Capabilities, DescribeRequest, Description, DirectoryMember,
    InviteOrganizationAccountRequest, OrganizationAccountInvitation,
    OrganizationAccountInvitationSupport, OrganizationAccountRemoval,
    RemoveOrganizationAccountRequest,
};

/// Core's key space for customer invitations.
const PREFIX: &str = "organization-invite-customer-";

#[derive(Default)]
struct Directory {
    /// Keys whose first invitation call happened.
    invited: HashSet<String>,
    /// Existing organizations: key → email of its account.
    organizations: HashMap<String, String>,
    /// Removal calls per key.
    removals: HashMap<String, u32>,
    /// Email of every key ever invited (behaviour selection).
    emails: HashMap<String, String>,
    /// `lagging` organizations the next removal does not see yet.
    lagging: HashSet<String>,
}

#[derive(Clone)]
struct Invitations {
    issuer: String,
    directory: Arc<Mutex<Directory>>,
    /// Test switches (see the module documentation).
    control: Option<std::path::PathBuf>,
}

fn key(provisioning_key: &str) -> Result<String, Error> {
    provisioning_key
        .strip_prefix(PREFIX)
        .map(str::to_owned)
        .ok_or(Error::Invalid)
}

impl Invitations {
    fn switched(&self, name: &str) -> bool {
        self.control
            .as_ref()
            .is_some_and(|dir| dir.join(name).exists())
    }

    fn directory(&self) -> Result<std::sync::MutexGuard<'_, Directory>, Error> {
        self.directory.lock().map_err(|_| Error::Unavailable)
    }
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
        Box::pin(async {
            Ok(OrganizationAccountInvitationSupport {
                removal_guard: !self.switched("unguarded"),
            })
        })
    }

    fn invite_organization_account(
        &self,
        input: InviteOrganizationAccountRequest,
    ) -> Call<'_, OrganizationAccountInvitation> {
        Box::pin(async move {
            let key = key(&input.provisioning_key)?;
            let email = input.email;
            let first = {
                let mut directory = self.directory()?;
                directory.emails.insert(key.clone(), email.clone());
                directory.invited.insert(key.clone())
            };
            if first && email.starts_with("flaky") {
                return Err(Error::Rejected);
            }
            if email.starts_with("slow") {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            }
            {
                let mut directory = self.directory()?;
                if directory
                    .organizations
                    .insert(key.clone(), email.clone())
                    .is_none()
                    && email.contains("lagging")
                {
                    directory.lagging.insert(key.clone());
                }
            }
            if first && email.starts_with("uncertain") {
                return Err(Error::Uncertain);
            }
            if first && email.starts_with("conflict") {
                return Err(Error::Conflict);
            }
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
            if input.allow_verified_accounts
                && self.switched("delay-raw-failure")
                && !input.provisioning_key.starts_with(PREFIX)
            {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                return Err(Error::Unavailable);
            }
            let key = key(&input.provisioning_key)?;
            let mut directory = self.directory()?;
            let email = directory.emails.get(&key).cloned().unwrap_or_default();
            let attempt = {
                let count = directory.removals.entry(key.clone()).or_default();
                *count += 1;
                *count
            };
            if email.starts_with("stuck") && attempt <= 2 {
                if attempt == 1 {
                    directory.organizations.remove(&key);
                    return Err(Error::Uncertain);
                }
                return Err(Error::Unavailable);
            }
            let exists = directory.organizations.contains_key(&key);
            if exists && email.contains("foreign") && self.switched("foreign-accounts") {
                return Err(Error::ForeignAccount);
            }
            if exists && email.contains("verified") && !input.allow_verified_accounts {
                return Err(Error::VerifiedAccount);
            }
            let removed = if directory.lagging.remove(&key) {
                false
            } else {
                directory.organizations.remove(&key).is_some()
            };
            Ok(OrganizationAccountRemoval {
                external_organization_id: format!("org-{key}"),
                removed,
            })
        })
    }

    fn get_account(&self, input: AccountRef) -> Call<'_, DirectoryMember> {
        Box::pin(async move {
            let key = input
                .subject
                .strip_prefix("invited-")
                .ok_or(Error::NotFound)?;
            let email = self
                .directory()?
                .organizations
                .get(key)
                .cloned()
                .ok_or(Error::NotFound)?;
            Ok(DirectoryMember {
                subject: input.subject.clone(),
                display_name: "Invited account".into(),
                email_verified: email.contains("verified"),
                email,
                active: true,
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
            directory: Arc::default(),
            control: std::env::var_os("PROVIDER_CONTROL_DIR").map(Into::into),
        },
        &std::env::var("PROVIDER_TOKEN")?,
    )?;
    tonic::transport::Server::builder()
        .add_service(grpc.into_service())
        .serve(address)
        .await?;
    Ok(())
}
