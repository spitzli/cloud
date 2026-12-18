use std::{
    collections::BTreeSet,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::{StreamExt, TryStreamExt, stream};
use provider::identity::{self, Provider};
use serde::Deserialize;
use serde_json::json;
use wire::{
    identity::{
        Capabilities, DescribeRequest, DirectoryMember, EnsureOrganizationRequest,
        ExternalOrganization, InviteOrganizationAccountRequest, ListGroupMembersRequest,
        ListGroupsRequest, ListMembersRequest, ListOrganizationsRequest,
        OrganizationAccountRemoval, OrganizationRef, RemoveOrganizationAccountRequest,
    },
    provider_common::{PageRequest, RequestContext},
};

use super::{
    accounts::request_id,
    installation_config::{Admin, authorize, reply},
};
use crate::{
    identity::IdentityBinding,
    storage::InstallationStore,
    storage::identity_organizations::{
        AccountAudit, AccountAuditResult, BindingDecision, BindingIntent, BindingResult,
        BindingWrite, CustomerInvite, OrganizationArchive, OrganizationBinding,
        PendingOrganization,
    },
};

#[derive(Clone)]
pub struct ExternalOrganizationConnector {
    provider: Arc<dyn Provider>,
    capabilities: Capabilities,
    instance: String,
    issuer: String,
    subjects: BTreeSet<String>,
    organization_ids: Option<BTreeSet<String>>,
    allow_provisioning: bool,
    allow_account_invitations: bool,
    allow_organization_archive: bool,
}

/// Binding comparisons only. Keep the configured path byte-for-byte, even
/// where URL serialization would rewrite it. See SQL customer_issuer.
fn binding_issuer(value: &str) -> String {
    let value = value.trim_end_matches('/');
    let Some((scheme, rest)) = value.split_once("://") else {
        return value.to_owned();
    };
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    let mut origin = format!("{scheme}://{authority}").to_ascii_lowercase();
    if let Some((host, port)) = origin.rsplit_once(':')
        && let Ok(port) = port.parse::<u16>()
    {
        origin = match (scheme.to_ascii_lowercase().as_str(), port) {
            ("http", 80) | ("https", 443) => host.to_owned(),
            _ => format!("{host}:{port}"),
        };
    }
    origin + path
}

impl ExternalOrganizationConnector {
    pub fn new(
        provider: Arc<dyn Provider>,
        capabilities: Capabilities,
        provider_instance: String,
        configured_issuer: &str,
        subjects: BTreeSet<String>,
        organization_ids: Option<BTreeSet<String>>,
        allow_provisioning: bool,
    ) -> anyhow::Result<Self> {
        anyhow::ensure!(
            capabilities.organizations,
            "identity provider does not support organizations"
        );
        anyhow::ensure!(
            (1..=64).contains(&provider_instance.len())
                && provider_instance.as_bytes()[0].is_ascii_alphanumeric()
                && provider_instance
                    .bytes()
                    .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-')),
            "invalid identity organization provider instance"
        );
        let issuer = url::Url::parse(configured_issuer)?;
        let loopback = match issuer.host() {
            Some(url::Host::Ipv4(address)) => address.is_loopback(),
            Some(url::Host::Ipv6(address)) => address.is_loopback(),
            Some(url::Host::Domain(host)) => host == "localhost",
            None => false,
        };
        anyhow::ensure!(
            (issuer.scheme() == "https" || (issuer.scheme() == "http" && loopback))
                && issuer.host().is_some()
                && issuer.username().is_empty()
                && issuer.password().is_none()
                && issuer.query().is_none()
                && issuer.fragment().is_none()
                && issuer.as_str().len() <= 2048,
            "invalid identity organization issuer"
        );
        anyhow::ensure!(
            !subjects.is_empty() && subjects.iter().all(|subject| valid_text(subject, 256)),
            "invalid identity organization operator subjects"
        );
        anyhow::ensure!(
            organization_ids.as_ref().is_none_or(|ids| {
                (1..=1024).contains(&ids.len()) && ids.iter().all(|id| valid_text(id, 256))
            }),
            "invalid identity organization scope"
        );
        anyhow::ensure!(
            !allow_provisioning || organization_ids.is_none(),
            "identity organization provisioning requires instance-wide scope"
        );
        anyhow::ensure!(
            !allow_provisioning || capabilities.organization_provisioning,
            "selected identity provider does not support organization provisioning"
        );
        Ok(Self {
            provider,
            capabilities,
            instance: provider_instance,
            issuer: binding_issuer(configured_issuer),
            subjects,
            organization_ids,
            allow_provisioning,
            allow_account_invitations: false,
            allow_organization_archive: false,
        })
    }

    pub fn with_account_invitations(mut self) -> anyhow::Result<Self> {
        anyhow::ensure!(
            self.can_provision(),
            "identity invitations require organization provisioning and instance-wide scope"
        );
        self.allow_account_invitations = true;
        Ok(self)
    }

    /// Lets the configured staff archive any onboarded Core organization.
    pub fn with_organization_archive(mut self) -> anyhow::Result<Self> {
        anyhow::ensure!(
            self.organization_ids.is_none(),
            "organization archive requires instance-wide scope"
        );
        self.allow_organization_archive = true;
        Ok(self)
    }

    fn permits(&self, external_id: &str) -> bool {
        self.organization_ids
            .as_ref()
            .is_none_or(|ids| ids.contains(external_id))
    }

    fn can_provision(&self) -> bool {
        self.allow_provisioning && self.capabilities.organization_provisioning
    }

    async fn list(
        &self,
        page: Option<PageRequest>,
    ) -> Result<wire::identity::OrganizationPage, Response> {
        let Some(ids) = &self.organization_ids else {
            return self
                .provider
                .list_organizations(ListOrganizationsRequest { page })
                .await
                .map_err(provider_error);
        };
        let page = page.unwrap_or(PageRequest {
            cursor: String::new(),
            limit: 50,
        });
        let offset = if page.cursor.is_empty() {
            0
        } else {
            page.cursor
                .parse::<usize>()
                .ok()
                .filter(|offset| *offset <= ids.len())
                .ok_or_else(|| reply(StatusCode::BAD_REQUEST, "invalid directory pagination"))?
        };
        let limit = (page.limit as usize).min(16);
        let page_ids: Vec<_> = ids.iter().skip(offset).take(limit).cloned().collect();
        let organizations = stream::iter(page_ids)
            .map(|id| async move {
                match self
                    .provider
                    .get_organization(OrganizationRef {
                        external_id: id.clone(),
                    })
                    .await
                {
                    Ok(organization) if organization.external_id == id => Ok(Some(organization)),
                    Ok(_) => Err(reply(
                        StatusCode::BAD_GATEWAY,
                        "identity provider returned an invalid organization",
                    )),
                    Err(identity::Error::NotFound) => Ok(None),
                    Err(error) => Err(provider_error(error)),
                }
            })
            .buffered(8)
            .try_filter_map(|organization| async move { Ok(organization) })
            .try_collect()
            .await?;
        let next = offset + limit;
        Ok(wire::identity::OrganizationPage {
            organizations,
            next_cursor: if next < ids.len() {
                next.to_string()
            } else {
                String::new()
            },
        })
    }

    fn permits_binding(&self, binding: &OrganizationBinding) -> bool {
        binding
            .external_id
            .as_deref()
            .is_none_or(|id| self.matches(binding) && self.permits(id))
    }

    fn matches(&self, binding: &OrganizationBinding) -> bool {
        binding.provider_instance.as_deref() == Some(&self.instance)
            && binding.issuer.as_deref() == Some(&self.issuer)
    }
}

pub(super) fn router() -> Router<Admin> {
    Router::new()
        .route(
            "/v1/operator/identity-organizations",
            get(external_organizations),
        )
        .route(
            "/v1/operator/identity-organizations/invitations",
            post(invite_account).layer(axum::extract::DefaultBodyLimit::max(4096)),
        )
        .route(
            "/v1/operator/identity-organizations/invitations/{key}",
            axum::routing::delete(remove_account),
        )
        .route(
            "/v1/operator/customer-invitations",
            get(customer_invitations)
                .post(invite_customer)
                .layer(axum::extract::DefaultBodyLimit::max(4096)),
        )
        .route(
            "/v1/operator/customer-invitations/{invitation}",
            axum::routing::delete(revoke_customer),
        )
        .route(
            "/v1/operator/customer-invitations/{invitation}/retry",
            post(retry_customer),
        )
        .route(
            "/v1/operator/customer-invitations/{invitation}/reconcile",
            post(reconcile_customer),
        )
        .route(
            "/v1/operator/identity-organizations/{organization}",
            get(binding).put(bind).delete(detach),
        )
        .route(
            "/v1/operator/onboarded-organizations/{organization}",
            axum::routing::delete(archive_onboarded),
        )
        .route(
            "/v1/operator/identity-organizations/{organization}/reconcile",
            post(reconcile),
        )
        .route(
            "/v1/operator/identity-organizations/{organization}/members",
            get(members),
        )
        .route(
            "/v1/operator/identity-organizations/{organization}/groups",
            get(groups),
        )
        .route(
            "/v1/operator/identity-organizations/{organization}/groups/{group}/members",
            get(group_members),
        )
}

async fn access<'a>(
    admin: &'a Admin,
    headers: &HeaderMap,
) -> Result<(&'a ExternalOrganizationConnector, IdentityBinding<'a>), Response> {
    let actor = authorize(admin, headers)
        .await
        .map_err(|status| reply(status, "operator authentication required"))?
        .ok_or_else(|| reply(StatusCode::FORBIDDEN, "staff identity required"))?;
    let connector = admin
        .organization_connector
        .as_ref()
        .ok_or_else(unavailable_capability)?;
    if !connector.subjects.contains(actor.subject()) {
        return Err(reply(
            StatusCode::FORBIDDEN,
            "identity organization access denied",
        ));
    }
    Ok((connector, actor))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct InviteAccount {
    provisioning_key: String,
    organization_name: String,
    email: String,
    given_name: String,
    family_name: String,
    send_invitation: bool,
}

async fn invite_account(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Json(input): Json<InviteAccount>,
) -> Result<Response, Response> {
    let (connector, actor) = access(&admin, &headers).await?;
    if !connector.allow_account_invitations {
        return Err(unavailable_capability());
    }
    let key = &input.provisioning_key;
    invitation_key(key)?;
    let email = input.email.trim().to_ascii_lowercase();
    let organization_name = input.organization_name.trim();
    let given_name = input.given_name.trim();
    let family_name = input.family_name.trim();
    if ![organization_name, given_name, family_name]
        .iter()
        .all(|value| valid_text(value, 100))
        || !valid_email(&email)
    {
        return Err(reply(StatusCode::BAD_REQUEST, "invalid invitation input"));
    }
    let request_id =
        request_id().map_err(|_| reply(StatusCode::SERVICE_UNAVAILABLE, "no request ID"))?;
    let provisioning_key = format!("{RAW_INVITE_PREFIX}{key}");
    let audit = |outcome, external_id| AccountAudit {
        request_id: &request_id,
        instance: &connector.instance,
        issuer: &connector.issuer,
        actor: &actor,
        operation: "invite",
        allow_verified_accounts: false,
        result_code: None,
        key: &provisioning_key,
        outcome,
        external_id,
    };
    record_account_audit(&admin, &audit("requested", None)).await?;
    let result = connector
        .provider
        .invite_organization_account(InviteOrganizationAccountRequest {
            provisioning_key: provisioning_key.clone(),
            organization_name: organization_name.to_owned(),
            email,
            given_name: given_name.to_owned(),
            family_name: family_name.to_owned(),
            context: Some(RequestContext {
                request_id: request_id.clone(),
            }),
            send_invitation: input.send_invitation,
        })
        .await;
    tracing::info!(
        request_id,
        staff = masked(actor.subject()),
        provider_instance = connector.instance,
        send_invitation = input.send_invitation,
        accepted = result.is_ok(),
        "identity organization account invitation requested"
    );
    let external = result
        .as_ref()
        .ok()
        .map(|r| r.external_organization_id.as_str());
    record_account_audit(
        &admin,
        &audit(if result.is_ok() { "applied" } else { "failed" }, external),
    )
    .await?;
    let response = match result {
        Ok(invitation) => directory_response(json!({
            "issuer": connector.issuer,
            "organizationId": invitation.external_organization_id,
            "subject": invitation.subject,
        })),
        Err(error) => provider_error(error),
    };
    Ok(with_correlation(response, &request_id))
}

/// Raw routes use `organization-invite-<key>`; customer invitations use
/// `organization-invite-customer-<key>`. Raw keys are 32 hex digits, so the raw
/// routes never reach a customer's provider organization. Both start with the
/// prefix the identity plugin's removal accepts.
const RAW_INVITE_PREFIX: &str = "organization-invite-";
const CUSTOMER_INVITE_PREFIX: &str = "organization-invite-customer-";

async fn record_account_audit(
    admin: &Admin,
    audit: &AccountAudit<'_>,
) -> Result<AccountAuditResult, Response> {
    admin
        .settings
        .audit_identity_account(audit)
        .await
        .map_err(log_database_error)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct InviteCustomer {
    operation_key: String,
    name: String,
    slug: String,
    email: String,
    given_name: String,
    family_name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Before {
    before: Option<String>,
}

async fn customer_invitations(
    State(admin): State<Admin>,
    Query(page): Query<Before>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let (connector, _) = access(&admin, &headers).await?;
    if !connector.allow_account_invitations {
        return Err(unavailable_capability());
    }
    let before = page
        .before
        .map(|id| {
            wire::id::parse(&id).ok_or_else(|| reply(StatusCode::BAD_REQUEST, "invalid cursor"))
        })
        .transpose()?;
    let request_id =
        request_id().map_err(|_| reply(StatusCode::SERVICE_UNAVAILABLE, "no request ID"))?;
    let page = admin
        .settings
        .customer_invitations(before, &request_id)
        .await
        .map_err(log_database_error)?;
    Ok(with_correlation(directory_response(page), &request_id))
}

/// Invites a customer company: provider organization and first account now,
/// Core organization at the account's first sign-in, SaaS instance at its start.
/// Retries reuse `operationKey`; the provider call is idempotent per key.
async fn invite_customer(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Json(input): Json<InviteCustomer>,
) -> Result<Response, Response> {
    let (connector, actor) = access(&admin, &headers).await?;
    invite(&admin, connector, &actor, input).await
}

/// Retries a pending invitation (provider outcome unknown or refused) with its
/// stored key and inputs, so a lost form never strands the slug.
async fn retry_customer(
    State(admin): State<Admin>,
    Path(invitation): Path<String>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let (connector, actor) = access(&admin, &headers).await?;
    let id = wire::id::parse(&invitation).ok_or_else(invitation_missing)?;
    let stored = admin
        .settings
        .customer_invitation(id)
        .await
        .map_err(log_database_error)?
        .ok_or_else(invitation_missing)?;
    let (Some(email), Some(given_name), Some(family_name)) =
        (stored.email, stored.given_name, stored.family_name)
    else {
        return Err(invitation_closed());
    };
    invite(
        &admin,
        connector,
        &actor,
        InviteCustomer {
            operation_key: stored.key,
            name: stored.name,
            slug: stored.slug,
            email,
            given_name,
            family_name,
        },
    )
    .await
}

async fn invite(
    admin: &Admin,
    connector: &ExternalOrganizationConnector,
    actor: &IdentityBinding<'_>,
    input: InviteCustomer,
) -> Result<Response, Response> {
    // with_account_invitations already requires provisioning and instance-wide
    // scope; a static organization_ids list could never admit the new organization.
    if !connector.allow_account_invitations || !connector.can_provision() {
        return Err(unavailable_capability());
    }
    invitation_key(&input.operation_key)?;
    let email = input.email.trim().to_ascii_lowercase();
    let (name, given_name, family_name) = (
        input.name.trim(),
        input.given_name.trim(),
        input.family_name.trim(),
    );
    if ![name, given_name, family_name]
        .iter()
        .all(|value| valid_text(value, 100))
        || !valid_email(&email)
        || !valid_text(&input.slug, 40)
        || !valid_organization_name(&format!("{name} · {}", input.slug))
    {
        return Err(reply(
            StatusCode::BAD_REQUEST,
            "invalid customer invitation",
        ));
    }
    let request_id =
        request_id().map_err(|_| reply(StatusCode::SERVICE_UNAVAILABLE, "no request ID"))?;
    let invite = CustomerInvite {
        key: &input.operation_key,
        name,
        slug: &input.slug,
        email: &email,
        given_name,
        family_name,
        instance: &connector.instance,
        issuer: &connector.issuer,
        request_id: &request_id,
        actor,
    };
    let record = admin
        .settings
        .begin_customer_invitation(&invite)
        .await
        .map_err(log_database_error)?;
    let outcome = match record.status.as_str() {
        "pending" => {
            let result = connector
                .provider
                .invite_organization_account(InviteOrganizationAccountRequest {
                    provisioning_key: format!("{CUSTOMER_INVITE_PREFIX}{}", input.operation_key),
                    organization_name: format!("{name} · {}", input.slug),
                    email: email.clone(),
                    given_name: given_name.to_owned(),
                    family_name: family_name.to_owned(),
                    context: Some(RequestContext {
                        request_id: request_id.clone(),
                    }),
                    send_invitation: true,
                })
                .await;
            match result {
                Ok(invitation) => {
                    let state = admin
                        .settings
                        .finish_customer_invitation(
                            &invite,
                            Ok((&invitation.external_organization_id, &invitation.subject)),
                        )
                        .await
                        .map_err(log_database_error)?;
                    if state == "closed" {
                        // Closed while the provider call ran, with a binding conflict.
                        Err(invitation_closed())
                    } else if state == "revoked" {
                        // Closed while the provider call ran: remove what it
                        // created through the connector that created it (never
                        // verified accounts without a confirmation).
                        let id = record.id.ok_or_else(database_error)?;
                        cleanup_attempt(
                            admin.settings.as_ref(),
                            connector,
                            id,
                            &request_id,
                            Some(actor),
                        )
                        .await
                        .map_err(log_database_error)?;
                        Err(invitation_closed())
                    } else {
                        Ok((state, Some(invitation.external_organization_id)))
                    }
                }
                Err(error) => {
                    let state = admin
                        .settings
                        .finish_customer_invitation(&invite, Err(provider_code(error)))
                        .await
                        .map_err(log_database_error)?;
                    Err(if state == "uncertain" {
                        reply(
                            StatusCode::BAD_GATEWAY,
                            "identity provider outcome is unknown; the call may still complete. Retry the invitation after two minutes",
                        )
                    } else {
                        provider_error(error)
                    })
                }
            }
        }
        "busy" => Err(reply(
            StatusCode::CONFLICT,
            "a provider call for this invitation may still be running; retry after two minutes",
        )),
        "slug" => Err(reply(
            StatusCode::CONFLICT,
            "slug is reserved or already taken",
        )),
        "conflict" => Err(reply(
            StatusCode::CONFLICT,
            "operation key was used with other inputs",
        )),
        "revoked" | "expired" => Err(invitation_closed()),
        _ => Ok((record.status.clone(), record.external_id.clone())),
    };
    let outcome = outcome.and_then(|(state, external)| match state.as_str() {
        "invited" | "joined" | "started" => Ok((state, external)),
        _ => Err(reply(
            StatusCode::CONFLICT,
            "identity organization or account is bound elsewhere",
        )),
    });
    tracing::info!(
        request_id,
        staff = masked(actor.subject()),
        provider_instance = connector.instance,
        invitation = record.id,
        recorded = record.status.as_str(),
        state = outcome.as_ref().ok().map(|(state, _)| state.as_str()),
        "customer invitation requested"
    );
    let response = match outcome {
        Ok((state, external)) => directory_response(json!({
            "id": record.id.map(|id| id.to_string()),
            "slug": input.slug,
            "state": state,
            "organizationId": external,
        })),
        Err(response) => response,
    };
    Ok(with_correlation(response, &request_id))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RevokeQuery {
    /// `verified-account`: staff deliberately remove a provider organization
    /// whose accounts may have verified their email.
    confirm: Option<String>,
}

fn confirmation(query: &RevokeQuery) -> Result<bool, Response> {
    match query.confirm.as_deref() {
        None => Ok(false),
        Some("verified-account") => Ok(true),
        Some(_) => Err(reply(StatusCode::BAD_REQUEST, "invalid confirmation")),
    }
}

async fn reconcile_customer(
    State(admin): State<Admin>,
    Path(invitation): Path<String>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let (connector, actor) = access(&admin, &headers).await?;
    if !connector.allow_account_invitations {
        return Err(unavailable_capability());
    }
    let id = wire::id::parse(&invitation).ok_or_else(invitation_missing)?;
    let request_id =
        request_id().map_err(|_| reply(StatusCode::SERVICE_UNAVAILABLE, "no request ID"))?;
    let reconciled = admin
        .settings
        .reconcile_customer_invitation(
            id,
            &request_id,
            &actor,
            &connector.instance,
            &connector.issuer,
        )
        .await
        .map_err(log_database_error)?;
    tracing::info!(%request_id, invitation=id, staff=masked(actor.subject()),
        provider_instance=connector.instance, reconciled, "customer invitation manual reconciliation");
    let response = if reconciled {
        StatusCode::NO_CONTENT.into_response()
    } else {
        reply(
            StatusCode::CONFLICT,
            "invitation is not awaiting manual reconciliation",
        )
    };
    Ok(with_correlation(response, &request_id))
}

// Leave five seconds for scheduling and recording the outcome. The gRPC
// request uses the same CALL_TIMEOUT, so it fits even at the boundary.
fn removal_fits(expires_at: Instant, now: Instant) -> bool {
    expires_at.saturating_duration_since(now) > identity::CALL_TIMEOUT + Duration::from_secs(5)
}

/// Revokes an invitation that was not joined yet and removes its provider
/// organization (and account) through the identity plugin. Repeating it
/// repeats a pending removal; for a joined invitation it removes the provider
/// organization once the Core organization is archived. The plugin removes
/// nothing while an account verified its email unless staff confirm with
/// `?confirm=verified-account`; the cleanup is then held (`accountVerified`).
/// 200 once the removal is confirmed, 202 while it is pending or held.
async fn revoke_customer(
    State(admin): State<Admin>,
    Path(invitation): Path<String>,
    Query(query): Query<RevokeQuery>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let (connector, actor) = access(&admin, &headers).await?;
    if !connector.allow_account_invitations {
        return Err(unavailable_capability());
    }
    let deliberate = confirmation(&query)?;
    let id = wire::id::parse(&invitation).ok_or_else(invitation_missing)?;
    let request_id =
        request_id().map_err(|_| reply(StatusCode::SERVICE_UNAVAILABLE, "no request ID"))?;
    // Core-side revoke first; the provider and the link guard are compared in
    // the same transaction, before any provider call.
    let revoked = admin
        .settings
        .revoke_customer_invitation(
            id,
            &request_id,
            &actor,
            &connector.instance,
            &connector.issuer,
            deliberate,
        )
        .await
        .map_err(log_database_error)?;
    let state = revoked.status.as_str();
    let body = |pending: bool, failure: Option<&str>| {
        json!({
            "id": id.to_string(),
            "state": state,
            "organizationId": null,
            "removed": false,
            "cleanupPending": pending,
            "failure": failure,
        })
    };
    let (status, body) = match state {
        "joined" => {
            return Ok(with_correlation(
                reply(
                    StatusCode::CONFLICT,
                    "the customer joined and the organization is not archived; archive it first",
                ),
                &request_id,
            ));
        }
        "missing" => return Err(invitation_missing()),
        _ if !revoked.cleanup => (StatusCode::OK, body(false, None)),
        _ if revoked.blocker.is_some() => {
            (StatusCode::ACCEPTED, body(true, revoked.blocker.as_deref()))
        }
        _ => {
            let mut body = cleanup_attempt(
                admin.settings.as_ref(),
                connector,
                id,
                &request_id,
                Some(&actor),
            )
            .await
            .map_err(log_database_error)?;
            body["state"] = json!(state);
            if let Some(code) = body["failure"].as_str().and_then(hold_code) {
                body["code"] = json!(code);
            }
            let pending = body["cleanupPending"] == json!(true);
            (
                if pending {
                    StatusCode::ACCEPTED
                } else {
                    StatusCode::OK
                },
                body,
            )
        }
    };
    let response = (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response();
    Ok(with_correlation(response, &request_id))
}

/// Removes the provider organization of a closed invitation through the
/// identity plugin and records the outcome; returns the receipt body.
/// Idempotent. Without a staff confirmation the plugin removes nothing while
/// an account verified its email (`allow_verified_accounts: false`), which
/// holds the cleanup. Other failures and a first "nothing there" keep it
/// pending for the sweep. `actor` is `None` for the sweep.
async fn cleanup_attempt(
    settings: &dyn InstallationStore,
    connector: &ExternalOrganizationConnector,
    id: i64,
    request_id: &str,
    actor: Option<&IdentityBinding<'_>>,
) -> anyhow::Result<serde_json::Value> {
    // Probe before claiming so no network wait separates the committed
    // revalidation from the destructive RPC. Guard failures also need a
    // lease to record their hold or backoff.
    let guard = removal_guard(connector).await;
    let Some(cleanup) = settings
        .claim_customer_cleanup(
            id,
            request_id,
            &connector.instance,
            &connector.issuer,
            actor,
        )
        .await?
    else {
        return Ok(json!({
            "id": id.to_string(), "organizationId": null, "removed": false,
            "cleanupPending": true, "failure": null,
        }));
    };
    let result = if guard.is_err_and(|error| error.is_some()) {
        // Even a transport error probing capabilities precedes dispatch.
        Err("guard_unavailable".to_owned())
    } else if removal_fits(cleanup.expires_at, Instant::now()) {
        tokio::time::timeout(
            identity::CALL_TIMEOUT,
            guarded_removal(
                connector,
                guard,
                format!("{CUSTOMER_INVITE_PREFIX}{}", cleanup.key),
                request_id,
                cleanup.confirmed,
            ),
        )
        .await
        .map_err(|_| "provider_uncertain".to_owned())
        .and_then(|result| result.map_err(removal_code))
        .and_then(|removal| {
            if removal.external_organization_id == cleanup.expected_external {
                Ok(removal)
            } else {
                Err("organization_mismatch".to_owned())
            }
        })
    } else {
        Err("lease_too_short".to_owned())
    };
    tracing::info!(
        request_id,
        invitation = id,
        staff = actor.map(|actor| masked(actor.subject())),
        provider_instance = connector.instance,
        confirmed = cleanup.confirmed,
        removed = result.as_ref().ok().map(|r| r.removed),
        failure = result.as_ref().err(),
        "customer invitation provider organization removal"
    );
    let outcome = match &result {
        Ok(removal) => Ok((removal.external_organization_id.as_str(), removal.removed)),
        Err(failure) => Err(failure.as_str()),
    };
    let pending = settings
        .customer_invitation_removed(
            id,
            outcome,
            request_id,
            actor,
            &connector.instance,
            &connector.issuer,
        )
        .await?;
    Ok(json!({
        "id": id.to_string(),
        "organizationId": result.as_ref().ok().map(|r| &r.external_organization_id),
        "removed": result.as_ref().is_ok_and(|r| r.removed),
        "cleanupPending": pending,
        "failure": result.as_ref().err().map(|failure| failure.strip_prefix("provider_").unwrap_or(failure)),
    }))
}

/// One removal through the identity plugin, only while it advertises the
/// removal guard, checked before every call: older plugins ignore
/// `allow_verified_accounts` and may delete every account of the
/// organization. `Err(None)`: not guarded, nothing called.
async fn removal_guard(
    connector: &ExternalOrganizationConnector,
) -> Result<(), Option<identity::Error>> {
    let support = connector
        .provider
        .check_organization_account_invitations(DescribeRequest {})
        .await
        .map_err(Some)?;
    if !support.removal_guard {
        return Err(None);
    }
    Ok(())
}

async fn guarded_removal(
    connector: &ExternalOrganizationConnector,
    guard: Result<(), Option<identity::Error>>,
    provisioning_key: String,
    request_id: &str,
    allow_verified_accounts: bool,
) -> Result<OrganizationAccountRemoval, Option<identity::Error>> {
    guard?;
    connector
        .provider
        .remove_organization_account(RemoveOrganizationAccountRequest {
            provisioning_key,
            context: Some(RequestContext {
                request_id: request_id.to_owned(),
            }),
            allow_verified_accounts,
        })
        .await
        .map_err(Some)
}

/// A refused removal: the plugin's verified- and foreign-account refusals and
/// a missing removal guard hold the cleanup; anything else keeps its fixed
/// provider code (an unavailable read wrote nothing, an uncertain removal is
/// confirmed by the next one and its recheck).
fn removal_code(error: Option<identity::Error>) -> String {
    match error {
        None => "removal_unguarded".to_owned(),
        Some(identity::Error::VerifiedAccount) => "verified_account".to_owned(),
        Some(identity::Error::ForeignAccount) => "foreign_account".to_owned(),
        Some(error) => format!("provider_{}", provider_code(error)),
    }
}

/// The operator-facing code of a held removal.
fn hold_code(failure: &str) -> Option<&'static str> {
    match failure {
        "verified_account" => Some("accountVerified"),
        "foreign_account" => Some("foreignAccount"),
        "removal_unguarded" => Some("removalUnguarded"),
        _ => None,
    }
}

/// The config-serve sweep: expires lapsed invitations (also without an
/// identity connector, so their contact data is erased) and retries due
/// provider removals through the connector that invited them.
pub async fn sweep_customer_invitations(
    settings: Arc<dyn InstallationStore>,
    connector: Option<ExternalOrganizationConnector>,
    seconds: u64,
) {
    let mut timer = tokio::time::interval(std::time::Duration::from_secs(seconds.max(1)));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        timer.tick().await;
        let Ok(request_id) = request_id() else {
            continue;
        };
        match settings.expire_customer_invitations(&request_id).await {
            Ok(0) => {}
            Ok(expired) => tracing::info!(
                event = "customer_invitations_expired",
                %request_id,
                expired,
                "lapsed customer invitations erased"
            ),
            Err(error) => tracing::warn!(
                event = "customer_invitation_expiry_failed",
                %request_id,
                error = %error,
                "customer invitation expiry temporarily unavailable"
            ),
        }
        let Some(connector) = connector
            .as_ref()
            .filter(|connector| connector.allow_account_invitations)
        else {
            continue;
        };
        let due = match settings
            .customer_invitation_cleanups(&connector.instance, &connector.issuer)
            .await
        {
            Ok(due) => due,
            Err(error) => {
                tracing::warn!(event = "customer_invitation_cleanup_failed", %request_id, error = %error,
                    "customer invitation cleanup temporarily unavailable");
                continue;
            }
        };
        for id in due {
            if let Err(error) =
                cleanup_attempt(settings.as_ref(), connector, id, &request_id, None).await
            {
                tracing::warn!(event = "customer_invitation_cleanup_failed", %request_id,
                    invitation = id, error = %error, "customer invitation removal not recorded");
            }
        }
    }
}

/// A staff subject in logs: a stable pseudonym, never the subject itself.
pub(crate) fn masked(subject: &str) -> String {
    use sha2::Digest;
    hex::encode(&sha2::Sha256::digest(subject.as_bytes())[..6])
}

/// The fixed provider failure codes recorded in invitation events.
fn provider_code(error: identity::Error) -> &'static str {
    match error {
        identity::Error::Invalid => "invalid",
        identity::Error::Rejected => "rejected",
        identity::Error::NotFound => "not_found",
        identity::Error::Forbidden => "forbidden",
        identity::Error::Stale => "stale",
        identity::Error::Conflict => "conflict",
        identity::Error::Unavailable => "unavailable",
        identity::Error::Unsupported => "unsupported",
        identity::Error::Uncertain => "uncertain",
        identity::Error::VerifiedAccount => "verified_account",
        identity::Error::ForeignAccount => "foreign_account",
        _ => "failed",
    }
}

fn invitation_missing() -> Response {
    reply(StatusCode::NOT_FOUND, "customer invitation not found")
}

fn invitation_closed() -> Response {
    reply(
        StatusCode::CONFLICT,
        "customer invitation was revoked or expired",
    )
}

/// The identity plugin's email rule: printable ASCII, at most 200 bytes, one
/// `@`, a local part of 1-64 bytes and a domain with a dot. The database
/// checks the same (plus lower case, as Core stores it).
fn valid_email(email: &str) -> bool {
    email.len() <= 200
        && email.bytes().all(|byte| byte.is_ascii_graphic())
        && email.split_once('@').is_some_and(|(local, domain)| {
            (1..=64).contains(&local.len()) && domain.contains('.') && !domain.contains('@')
        })
}

/// The identity plugin's organization name rule: at most 200 characters, no
/// control characters (Core also refuses surrounding whitespace).
fn valid_organization_name(name: &str) -> bool {
    !name.is_empty()
        && name == name.trim()
        && name.chars().count() <= 200
        && !name.chars().any(char::is_control)
}

fn invitation_key(key: &str) -> Result<(), Response> {
    if key.len() == 32
        && key
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        Ok(())
    } else {
        Err(reply(
            StatusCode::BAD_REQUEST,
            "invalid invitation operation key",
        ))
    }
}

/// Permanently removes the provider organization created for an invitation
/// key. Verified accounts only with `?confirm=verified-account`; otherwise the
/// plugin refuses (409 `accountVerified`).
async fn remove_account(
    State(admin): State<Admin>,
    Path(key): Path<String>,
    Query(query): Query<RevokeQuery>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let (connector, actor) = access(&admin, &headers).await?;
    if !connector.allow_account_invitations {
        return Err(unavailable_capability());
    }
    let confirmed = confirmation(&query)?;
    invitation_key(&key)?;
    let request_id =
        request_id().map_err(|_| reply(StatusCode::SERVICE_UNAVAILABLE, "no request ID"))?;
    let provisioning_key = format!("{RAW_INVITE_PREFIX}{key}");
    let audit = |outcome, external_id, result_code| AccountAudit {
        request_id: &request_id,
        instance: &connector.instance,
        issuer: &connector.issuer,
        actor: &actor,
        operation: "remove",
        allow_verified_accounts: confirmed,
        result_code,
        key: &provisioning_key,
        outcome,
        external_id,
    };
    let guard = removal_guard(connector).await;
    let result = if let Err(error) = guard {
        Err(error)
    } else {
        let claim = record_account_audit(&admin, &audit("requested", None, None)).await?;
        let lease = match claim {
            AccountAuditResult::Claimed(lease) => lease,
            AccountAuditResult::Blocked(reason) => {
                let status = if reason == "provider_id_unknown" {
                    StatusCode::BAD_REQUEST
                } else {
                    StatusCode::CONFLICT
                };
                return Ok(with_correlation((status, Json(json!({
                    "error": "cannot safely remove this invitation organization", "code": reason
                }))).into_response(), &request_id));
            }
            AccountAuditResult::Recorded => return Err(unavailable_capability()),
        };
        if !removal_fits(lease.expires_at, Instant::now()) {
            record_account_audit(&admin, &audit("failed", None, Some("lease_too_short"))).await?;
            return Ok(with_correlation(
                provider_error(identity::Error::Unavailable),
                &request_id,
            ));
        }
        tokio::time::timeout(
            identity::CALL_TIMEOUT,
            guarded_removal(connector, guard, lease.key, &request_id, lease.confirmed),
        )
        .await
        .unwrap_or(Err(Some(identity::Error::Uncertain)))
        .and_then(|removal| {
            if removal.external_organization_id == lease.expected_external {
                Ok(removal)
            } else {
                Err(Some(identity::Error::Uncertain))
            }
        })
    };
    let code = match &result {
        Ok(removal) if removal.removed => "removed".to_owned(),
        Ok(_) => "absent".to_owned(),
        Err(error) => removal_code(*error),
    };
    let external = result
        .as_ref()
        .ok()
        .map(|r| r.external_organization_id.as_str());
    record_account_audit(
        &admin,
        &audit(
            if result.is_ok() { "applied" } else { "failed" },
            external,
            Some(&code),
        ),
    )
    .await?;
    tracing::info!(
        confirmed,
        request_id,
        staff = masked(actor.subject()),
        provider_instance = connector.instance,
        organization_id = result
            .as_ref()
            .ok()
            .map(|r| r.external_organization_id.as_str()),
        removed = result.as_ref().ok().map(|r| r.removed),
        accepted = result.is_ok(),
        "identity organization account removal requested"
    );
    let response = match result {
        Ok(removal) => directory_response(json!({
            "issuer": connector.issuer,
            "organizationId": removal.external_organization_id,
            "removed": removal.removed,
        })),
        Err(None | Some(identity::Error::VerifiedAccount | identity::Error::ForeignAccount)) => {
            let error = match code.as_str() {
                "removal_unguarded" => {
                    "the identity plugin does not guard removals; upgrade it first"
                }
                "foreign_account" => {
                    "another account is in this organization; resolve it manually at the identity provider"
                }
                _ => {
                    "an account of this organization verified its email; confirm the removal deliberately"
                }
            };
            (
                StatusCode::CONFLICT,
                [(header::CACHE_CONTROL, "no-store")],
                Json(json!({ "error": error, "code": hold_code(&code) })),
            )
                .into_response()
        }
        Err(Some(error)) => provider_error(error),
    };
    Ok(with_correlation(response, &request_id))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ArchiveOrganization {
    /// Must be present; `null` asserts that no provider organization is linked.
    #[serde(default, deserialize_with = "present")]
    expected_identity_organization_id: Option<Option<String>>,
}

fn present<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(deserializer).map(Some)
}

/// Archives an onboarded Core organization and retires all access to what it owns.
async fn archive_onboarded(
    State(admin): State<Admin>,
    Path(organization): Path<String>,
    headers: HeaderMap,
    Json(input): Json<ArchiveOrganization>,
) -> Result<Response, Response> {
    let (connector, actor) = access(&admin, &headers).await?;
    if !connector.allow_organization_archive {
        return Err(unavailable_capability());
    }
    let org = parse_organization(&organization)?;
    let expected = input.expected_identity_organization_id.ok_or_else(|| {
        reply(
            StatusCode::BAD_REQUEST,
            "expectedIdentityOrganizationId is required",
        )
    })?;
    if expected.as_deref().is_some_and(|id| !valid_text(id, 256)) {
        return Err(reply(
            StatusCode::BAD_REQUEST,
            "invalid expected identity organization",
        ));
    }
    let request_id =
        request_id().map_err(|_| reply(StatusCode::SERVICE_UNAVAILABLE, "no request ID"))?;
    let result = admin
        .settings
        .archive_onboarded_organization(&OrganizationArchive {
            organization: org,
            request_id: &request_id,
            actor: &actor,
            instance: &connector.instance,
            issuer: &connector.issuer,
            expected_external_id: expected.as_deref(),
        })
        .await;
    let outcome = match &result {
        Ok(BindingDecision::Accepted(_)) => "archived",
        Ok(BindingDecision::Missing) => "missing",
        Ok(BindingDecision::Conflict | BindingDecision::Managed) => "conflict",
        Ok(BindingDecision::Stale) => "mismatch",
        Ok(BindingDecision::Denied) => "denied",
        Err(_) => "error",
    };
    tracing::info!(
        request_id,
        organization = org,
        staff = masked(actor.subject()),
        provider_instance = connector.instance,
        outcome,
        "onboarded organization archive requested"
    );
    let response = match result {
        Ok(BindingDecision::Accepted(external)) => directory_response(json!({
            "organizationId": org.to_string(),
            "archived": true,
            "externalOrganizationId": external,
        })),
        Ok(BindingDecision::Conflict | BindingDecision::Managed) => reply(
            StatusCode::CONFLICT,
            "identity organization link is unfinished or belongs to another connector",
        ),
        Ok(BindingDecision::Stale) => reply(
            StatusCode::CONFLICT,
            "expected identity organization does not match the link",
        ),
        Ok(BindingDecision::Missing) => not_found(),
        Ok(BindingDecision::Denied) => unavailable_capability(),
        Err(error) => log_database_error(error),
    };
    Ok(with_correlation(response, &request_id))
}

async fn binding(
    State(admin): State<Admin>,
    Path(organization): Path<String>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let (connector, _) = access(&admin, &headers).await?;
    let org = parse_organization(&organization)?;
    let binding = read_binding(&admin, org).await?;
    if !connector.permits_binding(&binding) {
        return Err(unavailable_capability());
    }
    Ok(binding_response(binding))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "snake_case", tag = "mode")]
enum Bind {
    Link { external_id: String },
    Provision,
}

async fn bind(
    State(admin): State<Admin>,
    Path(organization): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Bind>,
) -> Result<Response, Response> {
    match input {
        Bind::Link { external_id } if valid_text(&external_id, 256) => {
            change_binding(
                &admin,
                &organization,
                &headers,
                BindingIntent::Link(&external_id),
            )
            .await
        }
        Bind::Link { .. } => Err(reply(
            StatusCode::BAD_REQUEST,
            "invalid external organization id",
        )),
        Bind::Provision => {
            change_binding(&admin, &organization, &headers, BindingIntent::Provision).await
        }
    }
}

async fn reconcile(
    State(admin): State<Admin>,
    Path(organization): Path<String>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    change_binding(&admin, &organization, &headers, BindingIntent::Reconcile).await
}

async fn change_binding(
    admin: &Admin,
    organization: &str,
    headers: &HeaderMap,
    intent: BindingIntent<'_>,
) -> Result<Response, Response> {
    let (connector, actor) = access(admin, headers).await?;
    if matches!(intent, BindingIntent::Provision) && !connector.can_provision() {
        return Err(unavailable_capability());
    }
    if let BindingIntent::Link(external_id) = intent
        && !connector.permits(external_id)
    {
        return Err(unavailable_capability());
    }
    let org = parse_organization(organization)?;
    let revision = expected_revision(headers)?;
    let request_id = request_id().map_err(|_| database_error())?;
    let key = super::accounts::request_id().map_err(|_| database_error())?;
    let allowed_ids: Option<Vec<_>> = connector
        .organization_ids
        .as_ref()
        .map(|ids| ids.iter().cloned().collect());
    let write = BindingWrite {
        organization: org,
        revision,
        instance: &connector.instance,
        issuer: &connector.issuer,
        request_id: &request_id,
        actor: &actor,
        allowed_ids: allowed_ids.as_deref(),
        allow_provisioning: connector.can_provision(),
    };
    let result = run_binding(admin, connector, &write, intent, &key).await;
    Ok(with_correlation(
        result.unwrap_or_else(|response| response),
        &request_id,
    ))
}

async fn run_binding(
    admin: &Admin,
    connector: &ExternalOrganizationConnector,
    write: &BindingWrite<'_>,
    intent: BindingIntent<'_>,
    key: &str,
) -> Result<Response, Response> {
    let pending = accepted(
        admin
            .settings
            .begin_identity_organization_binding(write, intent, key)
            .await
            .map_err(log_database_error)?,
    )?;
    let remote = match &pending {
        PendingOrganization::Link { external_id } if connector.permits(external_id) => {
            connector
                .provider
                .get_organization(OrganizationRef {
                    external_id: external_id.clone(),
                })
                .await
        }
        PendingOrganization::Link { .. } => Err(identity::Error::Forbidden),
        PendingOrganization::Provision { key, name } if connector.can_provision() => {
            connector
                .provider
                .ensure_organization(EnsureOrganizationRequest {
                    provisioning_key: key.clone(),
                    name: name.clone(),
                    context: Some(RequestContext {
                        request_id: write.request_id.to_owned(),
                    }),
                })
                .await
        }
        PendingOrganization::Provision { .. } => Err(identity::Error::Uncertain),
    };
    let (result, response) = match &remote {
        Ok(external) if valid_external(external, &pending) => (
            BindingResult::Applied {
                external_id: &external.external_id,
                name: &external.name,
            },
            Ok(()),
        ),
        Ok(_) | Err(identity::Error::Uncertain | identity::Error::Unavailable)
            if matches!(pending, PendingOrganization::Provision { .. }) =>
        {
            (
                BindingResult::Unknown,
                Err(reply(
                    StatusCode::BAD_GATEWAY,
                    "organization provisioning outcome is unknown. Reconcile this binding.",
                )),
            )
        }
        Ok(_) => (
            BindingResult::Rejected,
            Err(reply(
                StatusCode::BAD_GATEWAY,
                "identity provider returned an invalid organization",
            )),
        ),
        Err(error) => (BindingResult::Rejected, Err(provider_error(*error))),
    };
    accepted(
        admin
            .settings
            .finish_identity_organization_binding(write.organization, write.request_id, result)
            .await
            .map_err(log_database_error)?,
    )?;
    tracing::info!(
        request_id = write.request_id,
        organization = write.organization,
        provider_instance = write.instance,
        staff = masked(write.actor.subject()),
        applied = response.is_ok(),
        "external identity organization operation completed"
    );
    response?;
    let binding = read_binding(admin, write.organization).await?;
    if binding.state != "linked" || binding.revision != write.revision + 2 {
        return Err(binding_changed());
    }
    Ok(binding_response(binding))
}

async fn detach(
    State(admin): State<Admin>,
    Path(organization): Path<String>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let (connector, actor) = access(&admin, &headers).await?;
    let org = parse_organization(&organization)?;
    let revision = expected_revision(&headers)?;
    let binding = read_binding(&admin, org).await?;
    if !connector.permits_binding(&binding) {
        return Err(unavailable_capability());
    }
    if binding.revision != revision {
        return Err(binding_changed());
    }
    let request_id = request_id().map_err(|_| database_error())?;
    let write = BindingWrite {
        organization: org,
        revision,
        instance: &connector.instance,
        issuer: &connector.issuer,
        request_id: &request_id,
        actor: &actor,
        allowed_ids: None,
        allow_provisioning: false,
    };
    let response = match admin
        .settings
        .detach_identity_organization_binding(&write)
        .await
    {
        Ok(decision) => match accepted(decision) {
            Ok(()) => {
                tracing::info!(
                    request_id,
                    organization = org,
                    staff = masked(actor.subject()),
                    "external identity organization detached"
                );
                (
                    StatusCode::NO_CONTENT,
                    [(header::CACHE_CONTROL, "no-store")],
                )
                    .into_response()
            }
            Err(response) => response,
        },
        Err(error) => log_database_error(error),
    };
    Ok(with_correlation(response, &request_id))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    cursor: Option<String>,
    limit: Option<u32>,
}

impl Page {
    fn request(self) -> Result<Option<PageRequest>, Response> {
        let cursor = self.cursor.unwrap_or_default();
        let limit = self.limit.unwrap_or(50);
        if cursor.len() > 2048
            || cursor.chars().any(char::is_control)
            || !(1..=identity::MAX_PAGE_SIZE).contains(&limit)
        {
            return Err(reply(
                StatusCode::BAD_REQUEST,
                "invalid directory pagination",
            ));
        }
        Ok(Some(PageRequest { cursor, limit }))
    }
}

async fn external_organizations(
    State(admin): State<Admin>,
    Query(page): Query<Page>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let (connector, _) = access(&admin, &headers).await?;
    let result = connector.list(page.request()?).await?;
    let organizations: Vec<_> = result
        .organizations
        .into_iter()
        .map(|organization| {
            json!({
                "external_id": organization.external_id,
                "name": organization.name,
                "primary_domain": organization.primary_domain,
                "active": organization.active
            })
        })
        .collect();
    Ok(directory_response(
        json!({"organizations": organizations, "next_cursor": result.next_cursor}),
    ))
}

async fn members(
    State(admin): State<Admin>,
    Path(organization): Path<String>,
    Query(page): Query<Page>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let (connector, _) = access(&admin, &headers).await?;
    if !connector.capabilities.directory_members {
        return Err(unavailable_capability());
    }
    let org = parse_organization(&organization)?;
    let (organization_id, revision) = linked_id(&admin, connector, org).await?;
    let result = connector
        .provider
        .list_organization_members(ListMembersRequest {
            organization_id,
            page: page.request()?,
        })
        .await
        .map_err(provider_error)?;
    verify_revision(&admin, org, revision).await?;
    Ok(directory_response(
        json!({"members": render_members(result.members), "next_cursor": result.next_cursor}),
    ))
}

async fn groups(
    State(admin): State<Admin>,
    Path(organization): Path<String>,
    Query(page): Query<Page>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let (connector, _) = access(&admin, &headers).await?;
    if !connector.capabilities.directory_groups {
        return Err(unavailable_capability());
    }
    let org = parse_organization(&organization)?;
    let (organization_id, revision) = linked_id(&admin, connector, org).await?;
    let result = connector
        .provider
        .list_organization_groups(ListGroupsRequest {
            organization_id,
            page: page.request()?,
        })
        .await
        .map_err(provider_error)?;
    verify_revision(&admin, org, revision).await?;
    let groups: Vec<_> = result
        .groups
        .into_iter()
        .map(|group| {
            json!({
                "external_id": group.external_id, "name": group.name
            })
        })
        .collect();
    Ok(directory_response(
        json!({"groups": groups, "next_cursor": result.next_cursor}),
    ))
}

async fn group_members(
    State(admin): State<Admin>,
    Path((organization, group_id)): Path<(String, String)>,
    Query(page): Query<Page>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let (connector, _) = access(&admin, &headers).await?;
    if !connector.capabilities.directory_group_members {
        return Err(unavailable_capability());
    }
    if !valid_text(&group_id, 256) {
        return Err(reply(StatusCode::BAD_REQUEST, "invalid directory group id"));
    }
    let org = parse_organization(&organization)?;
    let (organization_id, revision) = linked_id(&admin, connector, org).await?;
    let result = connector
        .provider
        .list_group_members(ListGroupMembersRequest {
            organization_id,
            group_id,
            page: page.request()?,
        })
        .await
        .map_err(provider_error)?;
    verify_revision(&admin, org, revision).await?;
    Ok(directory_response(
        json!({"members": render_members(result.members), "next_cursor": result.next_cursor}),
    ))
}

fn render_members(members: Vec<DirectoryMember>) -> Vec<serde_json::Value> {
    members
        .into_iter()
        .map(|member| {
            json!({
                "subject": member.subject,
                "display_name": member.display_name,
                "email": member.email,
                "email_verified": member.email_verified,
                "active": member.active
            })
        })
        .collect()
}

async fn linked_id(
    admin: &Admin,
    connector: &ExternalOrganizationConnector,
    org: i64,
) -> Result<(String, i64), Response> {
    let binding = read_binding(admin, org).await?;
    if !connector.matches(&binding) || binding.state != "linked" {
        return Err(reply(
            StatusCode::NOT_FOUND,
            "no organization is linked to this identity connector",
        ));
    }
    let id = binding.external_id.ok_or_else(database_error)?;
    if !connector.permits(&id) {
        return Err(unavailable_capability());
    }
    Ok((id, binding.revision))
}

async fn verify_revision(admin: &Admin, org: i64, revision: i64) -> Result<(), Response> {
    if read_binding(admin, org).await?.revision != revision {
        return Err(binding_changed());
    }
    Ok(())
}

async fn read_binding(admin: &Admin, org: i64) -> Result<OrganizationBinding, Response> {
    admin
        .settings
        .identity_organization_binding(org)
        .await
        .map_err(log_database_error)?
        .ok_or_else(not_found)
}

fn parse_organization(org: &str) -> Result<i64, Response> {
    wire::id::parse(org)
        .ok_or_else(|| reply(StatusCode::BAD_REQUEST, "invalid cloud organization id"))
}

fn expected_revision(headers: &HeaderMap) -> Result<i64, Response> {
    let header = headers.get(header::IF_MATCH).ok_or_else(|| {
        reply(
            StatusCode::PRECONDITION_REQUIRED,
            "an If-Match header is required",
        )
    })?;
    let revision = header
        .to_str()
        .ok()
        .and_then(|value| value.strip_prefix('"')?.strip_suffix('"'))
        .filter(|value| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|value| value.parse::<i64>().ok());
    revision.ok_or_else(|| {
        reply(
            StatusCode::BAD_REQUEST,
            "invalid identity organization revision",
        )
    })
}

fn accepted<T>(decision: BindingDecision<T>) -> Result<T, Response> {
    match decision {
        BindingDecision::Accepted(value) => Ok(value),
        BindingDecision::Missing => Err(not_found()),
        BindingDecision::Denied => Err(unavailable_capability()),
        BindingDecision::Stale => Err(binding_changed()),
        BindingDecision::Conflict => Err(reply(
            StatusCode::CONFLICT,
            "organization binding conflicts with an existing binding, unfinished operation, or connector",
        )),
        BindingDecision::Managed => Err(reply(
            StatusCode::CONFLICT,
            "this organization came from a customer invitation; the identity plugin manages its provider organization. Link it by external ID instead of provisioning it",
        )),
    }
}

fn valid_text(value: &str, limit: usize) -> bool {
    !value.is_empty()
        && value == value.trim()
        && value.len() <= limit
        && !value.chars().any(char::is_control)
}

fn valid_external(organization: &ExternalOrganization, pending: &PendingOrganization) -> bool {
    organization.active
        && valid_text(&organization.external_id, 256)
        && !organization.name.trim().is_empty()
        && organization.name.chars().count() <= 256
        && !organization.name.chars().any(char::is_control)
        && match pending {
            PendingOrganization::Link { external_id } => organization.external_id == *external_id,
            PendingOrganization::Provision { .. } => true,
        }
}

fn not_found() -> Response {
    reply(StatusCode::NOT_FOUND, "cloud organization not found")
}

fn unavailable_capability() -> Response {
    reply(
        StatusCode::NOT_FOUND,
        "identity organization capability is unavailable",
    )
}

fn binding_changed() -> Response {
    reply(
        StatusCode::PRECONDITION_FAILED,
        "identity organization binding changed",
    )
}

fn database_error() -> Response {
    reply(
        StatusCode::SERVICE_UNAVAILABLE,
        "identity organization storage unavailable",
    )
}

fn log_database_error(error: anyhow::Error) -> Response {
    tracing::error!(%error, "identity organization database operation failed");
    database_error()
}

fn provider_error(error: identity::Error) -> Response {
    let (status, message) = match error {
        identity::Error::Invalid => (
            StatusCode::BAD_REQUEST,
            "identity provider rejected the request",
        ),
        identity::Error::NotFound => (StatusCode::NOT_FOUND, "external directory item not found"),
        identity::Error::Conflict | identity::Error::Stale => {
            (StatusCode::CONFLICT, "external organization conflict")
        }
        identity::Error::Unsupported => return unavailable_capability(),
        _ => (
            StatusCode::BAD_GATEWAY,
            "identity organization provider unavailable",
        ),
    };
    reply(status, message)
}

fn binding_response(binding: OrganizationBinding) -> Response {
    (
        [
            (header::ETAG, format!("\"{}\"", binding.revision)),
            (header::CACHE_CONTROL, "no-store".to_owned()),
        ],
        Json(binding),
    )
        .into_response()
}

fn directory_response(body: serde_json::Value) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

fn with_correlation(mut response: Response, request_id: &str) -> Response {
    if let Ok(value) = HeaderValue::from_str(request_id) {
        response.headers_mut().insert("x-request-id", value);
    }
    response
}

#[cfg(test)]
mod tests {
    #[test]
    fn binding_issuer_matches_postgres() {
        let cases: Vec<(String, String)> =
            serde_json::from_str(include_str!("../../../../tests/customer-issuers.json")).unwrap();
        for (raw, expected) in cases {
            assert_eq!(super::binding_issuer(&raw), expected);
            assert_eq!(super::binding_issuer(&expected), expected);
        }
    }

    #[test]
    fn delayed_removal_requires_the_full_rpc_deadline_and_margin() {
        let now = super::Instant::now();
        let boundary = now + super::identity::CALL_TIMEOUT + super::Duration::from_secs(5);
        assert!(super::removal_fits(
            boundary + super::Duration::from_millis(1),
            now
        ));
        assert!(!super::removal_fits(boundary, now));
        assert!(!super::removal_fits(now, boundary));
    }

    /// The plugin's input rules, from the boundary cases every path shares.
    #[test]
    fn invitation_inputs_follow_the_shared_limits() {
        let limits: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../tests/customer-invitation-limits.json"
        ))
        .unwrap();
        let normalization = &limits["normalization"];
        assert_eq!(
            normalization["name"].as_str().unwrap().trim(),
            normalization["expectedName"]
        );
        assert_eq!(
            normalization["email"]
                .as_str()
                .unwrap()
                .trim()
                .to_ascii_lowercase(),
            normalization["expectedEmail"]
        );
        let cases = |kind: &str, verdict: &str| {
            limits[kind][verdict]
                .as_array()
                .unwrap()
                .iter()
                .map(|value| value.as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        for email in cases("emails", "valid") {
            assert!(super::valid_email(&email), "{email}");
        }
        for email in cases("emails", "invalid") {
            assert!(!super::valid_email(&email), "{email}");
        }
        for name in cases("names", "valid") {
            assert!(super::valid_text(&name, 100), "{name}");
        }
        for name in cases("names", "invalid") {
            assert!(!super::valid_text(&name, 100), "{name}");
        }
    }
}
