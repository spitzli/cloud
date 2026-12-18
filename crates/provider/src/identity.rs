//! Transport for the deployment-selected identity provider. The service
//! credential authenticates Core to the provider; Cloud authorization stays in Core.

use std::{future::Future, pin::Pin, time::Duration};

use subtle::ConstantTimeEq;
use tonic::{
    Request, Response, Status,
    metadata::{Ascii, MetadataValue},
    transport::{Channel, ClientTlsConfig, Endpoint},
};
use wire::identity::{
    AccountRef, Catalog, CatalogRequest, ChangeSettingRequest, DescribeRequest, Description,
    DirectoryGroup, DirectoryMember, EnsureOrganizationRequest, ExternalOrganization, GroupPage,
    InviteOrganizationAccountRequest, ListGroupMembersRequest, ListGroupsRequest,
    ListMembersRequest, ListOrganizationsRequest, MemberPage, OrganizationAccountInvitation,
    OrganizationAccountInvitationSupport, OrganizationAccountRemoval, OrganizationPage,
    OrganizationRef, RemoveOrganizationAccountRequest, SettingKey, SettingSnapshot,
    identity_provider_client::IdentityProviderClient,
    identity_provider_server::{IdentityProvider, IdentityProviderServer},
};
use wire::provider_common::{PageRequest, RequestContext};

pub const CONTRACT: &str = "spitzli.provider.identity.v1.IdentityProvider";
pub const MAX_JSON_BYTES: usize = 128 * 1024;
pub const MAX_FRAME_BYTES: usize = 256 * 1024;
pub const MAX_PAGE_SIZE: u32 = 100;
pub const CALL_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    #[error("invalid identity provider input")]
    Invalid,
    #[error("identity provider rejected the setting value")]
    Rejected,
    #[error("identity provider item was not found")]
    NotFound,
    #[error("identity provider rejected this permission")]
    Forbidden,
    #[error("identity provider revision changed")]
    Stale,
    #[error("identity provider refused removal of a verified account")]
    VerifiedAccount,
    #[error("identity provider found another account in the organization")]
    ForeignAccount,
    #[error("identity provider reported a conflict")]
    Conflict,
    #[error("identity provider is unavailable")]
    Unavailable,
    #[error("identity provider capability is not supported")]
    Unsupported,
    #[error("identity provider change outcome is uncertain")]
    Uncertain,
}

pub type Call<'a, T> = Pin<Box<dyn Future<Output = Result<T, Error>> + Send + 'a>>;

fn unsupported<T>() -> Call<'static, T> {
    Box::pin(async { Err(Error::Unsupported) })
}

pub trait Provider: Send + Sync + 'static {
    fn describe(&self) -> Call<'_, Description>;
    fn catalog(&self) -> Call<'_, Catalog> {
        unsupported()
    }
    fn read_setting(&self, _input: SettingKey) -> Call<'_, SettingSnapshot> {
        unsupported()
    }
    fn change_setting(&self, _input: ChangeSettingRequest) -> Call<'_, SettingSnapshot> {
        unsupported()
    }
    fn list_organizations(&self, _input: ListOrganizationsRequest) -> Call<'_, OrganizationPage> {
        unsupported()
    }
    fn get_organization(&self, _input: OrganizationRef) -> Call<'_, ExternalOrganization> {
        unsupported()
    }
    fn ensure_organization(
        &self,
        _input: EnsureOrganizationRequest,
    ) -> Call<'_, ExternalOrganization> {
        unsupported()
    }
    fn check_organization_account_invitations(
        &self,
        _input: DescribeRequest,
    ) -> Call<'_, OrganizationAccountInvitationSupport> {
        unsupported()
    }
    fn invite_organization_account(
        &self,
        _input: InviteOrganizationAccountRequest,
    ) -> Call<'_, OrganizationAccountInvitation> {
        unsupported()
    }
    /// Callers must require `removal_guard` before each removal. Providers
    /// may return `Error::Unavailable` only before any write. If a write
    /// may have happened, report `Error::Uncertain` on failure.
    fn remove_organization_account(
        &self,
        _input: RemoveOrganizationAccountRequest,
    ) -> Call<'_, OrganizationAccountRemoval> {
        unsupported()
    }
    fn get_account(&self, _input: AccountRef) -> Call<'_, DirectoryMember> {
        unsupported()
    }
    fn list_organization_members(&self, _input: ListMembersRequest) -> Call<'_, MemberPage> {
        unsupported()
    }
    fn list_organization_groups(&self, _input: ListGroupsRequest) -> Call<'_, GroupPage> {
        unsupported()
    }
    fn list_group_members(&self, _input: ListGroupMembersRequest) -> Call<'_, MemberPage> {
        unsupported()
    }
}

fn authorization(token: &str) -> anyhow::Result<MetadataValue<Ascii>> {
    anyhow::ensure!(
        (32..=1024).contains(&token.len()) && token.bytes().all(|byte| byte.is_ascii_graphic()),
        "identity provider credential must contain 32–1024 non-whitespace ASCII bytes"
    );
    let mut value: MetadataValue<_> = format!("Bearer {token}").parse()?;
    value.set_sensitive(true);
    Ok(value)
}

#[derive(Clone)]
pub struct Remote {
    client: IdentityProviderClient<Channel>,
    token: MetadataValue<Ascii>,
}

impl Remote {
    pub fn new(uri: String, token: &str) -> anyhow::Result<Self> {
        anyhow::ensure!(
            !uri.contains('#'),
            "identity provider endpoint must be a bare origin"
        );
        let mut endpoint = Endpoint::from_shared(uri)?
            .timeout(CALL_TIMEOUT)
            .connect_timeout(Duration::from_secs(2));
        let uri = endpoint.uri();
        anyhow::ensure!(
            (uri.path().is_empty() || uri.path() == "/")
                && uri.query().is_none()
                && uri
                    .authority()
                    .is_some_and(|authority| !authority.as_str().contains('@')),
            "identity provider endpoint must be a bare origin"
        );
        match (uri.scheme_str(), uri.host()) {
            (Some("https"), Some(_)) => {
                endpoint = endpoint.tls_config(ClientTlsConfig::new().with_native_roots())?;
            }
            (Some("http"), Some("127.0.0.1" | "[::1]")) => {}
            _ => anyhow::bail!("identity provider endpoint requires TLS or a loopback IP"),
        }
        Ok(Self {
            client: IdentityProviderClient::new(endpoint.connect_lazy())
                .max_decoding_message_size(MAX_FRAME_BYTES)
                .max_encoding_message_size(MAX_FRAME_BYTES),
            token: authorization(token)?,
        })
    }

    fn request<T: Valid>(&self, input: T) -> Result<Request<T>, Error> {
        if !input.valid() {
            return Err(Error::Invalid);
        }
        let mut request = Request::new(input);
        request.set_timeout(CALL_TIMEOUT);
        request
            .metadata_mut()
            .insert("authorization", self.token.clone());
        Ok(request)
    }
}

pub struct Grpc<P> {
    provider: P,
    authorization: MetadataValue<Ascii>,
}

impl<P: Provider> Grpc<P> {
    pub fn new(provider: P, token: &str) -> anyhow::Result<Self> {
        Ok(Self {
            provider,
            authorization: authorization(token)?,
        })
    }

    pub fn into_service(self) -> IdentityProviderServer<Self> {
        IdentityProviderServer::new(self)
            .max_decoding_message_size(MAX_FRAME_BYTES)
            .max_encoding_message_size(MAX_FRAME_BYTES)
    }

    fn authenticated<T: Valid>(&self, request: Request<T>) -> Result<T, Box<Status>> {
        let provided = request.metadata().get("authorization");
        if !provided
            .is_some_and(|value| bool::from(self.authorization.as_bytes().ct_eq(value.as_bytes())))
        {
            return Err(Box::new(Status::unauthenticated(
                "invalid provider credential",
            )));
        }
        let input = request.into_inner();
        if !input.valid() {
            return Err(Box::new(status(Error::Invalid)));
        }
        Ok(input)
    }
}

const REASON: &str = "spitzli-reason";
const FOREIGN_ACCOUNT: &str = "foreign_account";
const VERIFIED_ACCOUNT: &str = "verified_account";
const REMOVAL_READ_UNAVAILABLE: &str = "removal_read_unavailable";

fn decode<T: Valid>(
    response: Result<Response<T>, Status>,
    mutation: bool,
    reference: Option<&str>,
) -> Result<T, Error> {
    use tonic::Code;
    let fallback = if mutation {
        Error::Uncertain
    } else {
        Error::Unavailable
    };
    let value = response
        .map_err(|status| {
            let reason = status.metadata().get(REASON).and_then(|v| v.to_str().ok());
            match (status.code(), reason) {
                (Code::FailedPrecondition, Some(FOREIGN_ACCOUNT)) if T::REMOVAL => {
                    Error::ForeignAccount
                }
                (Code::FailedPrecondition, Some(VERIFIED_ACCOUNT)) if T::REMOVAL => {
                    Error::VerifiedAccount
                }
                // A transport failure during a write still has an uncertain outcome.
                (Code::Unavailable, Some(REMOVAL_READ_UNAVAILABLE)) if T::REMOVAL => {
                    Error::Unavailable
                }
                (Code::InvalidArgument, _) => Error::Invalid,
                (Code::OutOfRange, _) => Error::Rejected,
                (Code::NotFound, _) => Error::NotFound,
                (Code::PermissionDenied, _) => Error::Forbidden,
                (Code::FailedPrecondition, _) => Error::Stale,
                (Code::AlreadyExists, _) => Error::Conflict,
                (Code::Unimplemented, _) => Error::Unsupported,
                (Code::Aborted, _) => Error::Uncertain,
                _ => fallback,
            }
        })?
        .into_inner();
    if !value.valid() || reference.is_some_and(|expected| value.external_ref() != Some(expected)) {
        return Err(fallback);
    }
    Ok(value)
}

fn encode<T: Valid>(
    result: Result<T, Error>,
    mutation: bool,
    reference: Option<&str>,
) -> Result<Response<T>, Status> {
    let value = result.map_err(|error| {
        let mut failure = status(error);
        if T::REMOVAL && error == Error::Unavailable {
            failure.metadata_mut().insert(
                REASON,
                tonic::metadata::MetadataValue::from_static(REMOVAL_READ_UNAVAILABLE),
            );
        }
        failure
    })?;
    if !value.valid() || reference.is_some_and(|expected| value.external_ref() != Some(expected)) {
        return Err(status(if mutation {
            Error::Uncertain
        } else {
            Error::Unavailable
        }));
    }
    Ok(Response::new(value))
}

fn status(error: Error) -> Status {
    use tonic::Code;
    let code = match error {
        Error::Invalid => Code::InvalidArgument,
        Error::Rejected => Code::OutOfRange,
        Error::NotFound => Code::NotFound,
        Error::Forbidden => Code::PermissionDenied,
        Error::Stale | Error::VerifiedAccount | Error::ForeignAccount => Code::FailedPrecondition,
        Error::Conflict => Code::AlreadyExists,
        Error::Unavailable => Code::Unavailable,
        Error::Unsupported => Code::Unimplemented,
        Error::Uncertain => Code::Aborted,
    };
    let mut failure = Status::new(code, error.to_string());
    let reason = match error {
        Error::VerifiedAccount => VERIFIED_ACCOUNT,
        Error::ForeignAccount => FOREIGN_ACCOUNT,
        _ => return failure,
    };
    failure
        .metadata_mut()
        .insert(REASON, tonic::metadata::MetadataValue::from_static(reason));
    failure
}

macro_rules! rpc {
    ($($method:ident($input:ty) -> $output:ty, $mutation:literal;)*) => {
        impl Provider for Remote {
            fn describe(&self) -> Call<'_, Description> {
                Box::pin(async {
                    decode(self.client.clone().describe(self.request(DescribeRequest {})?).await, false, None)
                })
            }
            fn catalog(&self) -> Call<'_, Catalog> {
                Box::pin(async {
                    decode(self.client.clone().catalog(self.request(CatalogRequest {})?).await, false, None)
                })
            }
            $(
                fn $method(&self, input: $input) -> Call<'_, $output> {
                    Box::pin(async move {
                        let request = self.request(input)?;
                        let reference = request.get_ref().external_ref().map(str::to_owned);
                        decode(self.client.clone().$method(request).await, $mutation, reference.as_deref())
                    })
                }
            )*
        }

        #[tonic::async_trait]
        impl<P: Provider> IdentityProvider for Grpc<P> {
            async fn describe(&self, request: Request<DescribeRequest>) -> Result<Response<Description>, Status> {
                self.authenticated(request).map_err(|status| *status)?;
                encode(self.provider.describe().await, false, None)
            }
            async fn catalog(&self, request: Request<CatalogRequest>) -> Result<Response<Catalog>, Status> {
                self.authenticated(request).map_err(|status| *status)?;
                encode(self.provider.catalog().await, false, None)
            }
            $(
                async fn $method(&self, request: Request<$input>) -> Result<Response<$output>, Status> {
                    let input = self.authenticated(request).map_err(|status| *status)?;
                    let reference = input.external_ref().map(str::to_owned);
                    encode(self.provider.$method(input).await, $mutation, reference.as_deref())
                }
            )*
        }
    };
}

rpc! {
    read_setting(SettingKey) -> SettingSnapshot, false;
    change_setting(ChangeSettingRequest) -> SettingSnapshot, true;
    list_organizations(ListOrganizationsRequest) -> OrganizationPage, false;
    get_organization(OrganizationRef) -> ExternalOrganization, false;
    ensure_organization(EnsureOrganizationRequest) -> ExternalOrganization, true;
    check_organization_account_invitations(DescribeRequest) -> OrganizationAccountInvitationSupport, false;
    invite_organization_account(InviteOrganizationAccountRequest) -> OrganizationAccountInvitation, true;
    remove_organization_account(RemoveOrganizationAccountRequest) -> OrganizationAccountRemoval, true;
    get_account(AccountRef) -> DirectoryMember, false;
    list_organization_members(ListMembersRequest) -> MemberPage, false;
    list_organization_groups(ListGroupsRequest) -> GroupPage, false;
    list_group_members(ListGroupMembersRequest) -> MemberPage, false;
}

trait Valid {
    const REMOVAL: bool = false;
    fn valid(&self) -> bool;

    fn external_ref(&self) -> Option<&str> {
        None
    }
}

impl Valid for DescribeRequest {
    fn valid(&self) -> bool {
        true
    }
}

impl Valid for CatalogRequest {
    fn valid(&self) -> bool {
        true
    }
}

fn text(value: &str, max: usize) -> bool {
    value.len() <= max && !value.chars().any(char::is_control)
}

fn nonempty(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && text(value, max)
}

fn organization_name(value: &str) -> bool {
    !value.trim().is_empty() && value.chars().count() <= 256 && !value.chars().any(char::is_control)
}

fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn json_object(bytes: &[u8]) -> Option<serde_json::Value> {
    if bytes.len() > MAX_JSON_BYTES {
        return None;
    }
    serde_json::from_slice::<serde_json::Value>(bytes)
        .ok()
        .filter(serde_json::Value::is_object)
}

fn oidc_issuer(value: &str) -> bool {
    if !text(value, 2048) || value.contains('#') {
        return false;
    }
    let Ok(uri) = value.parse::<tonic::codegen::http::Uri>() else {
        return false;
    };
    uri.authority()
        .is_some_and(|authority| !authority.as_str().contains('@'))
        && uri.query().is_none()
        && matches!(
            (uri.scheme_str(), uri.host()),
            (Some("https"), Some(_)) | (Some("http"), Some("127.0.0.1" | "[::1]"))
        )
}

fn request_context(context: Option<&RequestContext>) -> bool {
    context.is_some_and(|context| hex(&context.request_id, 32))
}

fn page_query(page: Option<&PageRequest>) -> bool {
    page.is_some_and(|page| text(&page.cursor, 2048) && (1..=MAX_PAGE_SIZE).contains(&page.limit))
}

fn page_result<T: Valid>(cursor: &str, results: &[T]) -> bool {
    text(cursor, 2048)
        && results.len() <= MAX_PAGE_SIZE as usize
        && results.iter().all(Valid::valid)
}

impl Valid for Description {
    fn valid(&self) -> bool {
        self.contract == CONTRACT
            && nonempty(&self.name, 128)
            && self.capabilities.is_some()
            && if self.oidc_issuer.is_empty() {
                self.capabilities
                    .as_ref()
                    .is_some_and(|caps| !caps.authentication)
            } else {
                oidc_issuer(&self.oidc_issuer)
            }
    }
}

impl Valid for Catalog {
    fn valid(&self) -> bool {
        json_object(&self.json).is_some()
    }
}

impl Valid for SettingKey {
    fn valid(&self) -> bool {
        nonempty(&self.scope, 128)
            && nonempty(&self.group, 64)
            && text(&self.locale, 35)
            && text(&self.variant, 64)
    }
}

impl Valid for SettingSnapshot {
    fn valid(&self) -> bool {
        json_object(&self.json).is_some_and(|value| {
            value["revision"]
                .as_str()
                .is_some_and(|revision| hex(revision, 64))
        })
    }
}

impl Valid for ChangeSettingRequest {
    fn valid(&self) -> bool {
        self.key.as_ref().is_some_and(Valid::valid)
            && request_context(self.context.as_ref())
            && hex(&self.expected_revision, 64)
            && if self.reset {
                self.patch_json.is_empty()
            } else {
                json_object(&self.patch_json)
                    .is_some_and(|value| value.as_object().is_some_and(|object| !object.is_empty()))
            }
    }
}

impl Valid for ListOrganizationsRequest {
    fn valid(&self) -> bool {
        page_query(self.page.as_ref())
    }
}

impl Valid for OrganizationRef {
    fn valid(&self) -> bool {
        nonempty(&self.external_id, 256)
    }

    fn external_ref(&self) -> Option<&str> {
        Some(&self.external_id)
    }
}

impl Valid for ExternalOrganization {
    fn valid(&self) -> bool {
        nonempty(&self.external_id, 256)
            && organization_name(&self.name)
            && text(&self.primary_domain, 253)
    }

    fn external_ref(&self) -> Option<&str> {
        Some(&self.external_id)
    }
}

impl Valid for OrganizationPage {
    fn valid(&self) -> bool {
        page_result(&self.next_cursor, &self.organizations)
    }
}

impl Valid for OrganizationAccountInvitationSupport {
    fn valid(&self) -> bool {
        true
    }
}

impl Valid for InviteOrganizationAccountRequest {
    fn valid(&self) -> bool {
        EnsureOrganizationRequest {
            provisioning_key: self.provisioning_key.clone(),
            name: self.organization_name.clone(),
            context: self.context.clone(),
        }
        .valid()
            && self.email.len() <= 254
            && self.email.bytes().all(|byte| byte.is_ascii_graphic())
            && self.email.split_once('@').is_some_and(|(local, domain)| {
                !local.is_empty()
                    && local.len() <= 64
                    && domain.contains('.')
                    && !domain.contains('@')
            })
            && nonempty(&self.given_name, 100)
            && nonempty(&self.family_name, 100)
    }
}

impl Valid for OrganizationAccountInvitation {
    fn valid(&self) -> bool {
        nonempty(&self.external_organization_id, 256) && nonempty(&self.subject, 256)
    }
}

impl Valid for RemoveOrganizationAccountRequest {
    fn valid(&self) -> bool {
        EnsureOrganizationRequest {
            provisioning_key: self.provisioning_key.clone(),
            name: "removal".into(),
            context: self.context.clone(),
        }
        .valid()
    }
}

impl Valid for OrganizationAccountRemoval {
    const REMOVAL: bool = true;
    fn valid(&self) -> bool {
        nonempty(&self.external_organization_id, 256)
    }
}

impl Valid for EnsureOrganizationRequest {
    fn valid(&self) -> bool {
        nonempty(&self.provisioning_key, 128)
            && self.provisioning_key.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'.')
            })
            && organization_name(&self.name)
            && request_context(self.context.as_ref())
    }
}

impl Valid for AccountRef {
    fn valid(&self) -> bool {
        nonempty(&self.subject, 256)
    }

    fn external_ref(&self) -> Option<&str> {
        Some(&self.subject)
    }
}

impl Valid for ListMembersRequest {
    fn valid(&self) -> bool {
        nonempty(&self.organization_id, 256) && page_query(self.page.as_ref())
    }
}

impl Valid for DirectoryMember {
    fn valid(&self) -> bool {
        nonempty(&self.subject, 256)
            && text(&self.display_name, 256)
            && text(&self.email, 254)
            && (!self.email_verified || !self.email.is_empty())
    }

    fn external_ref(&self) -> Option<&str> {
        Some(&self.subject)
    }
}

impl Valid for MemberPage {
    fn valid(&self) -> bool {
        page_result(&self.next_cursor, &self.members)
    }
}

impl Valid for ListGroupsRequest {
    fn valid(&self) -> bool {
        nonempty(&self.organization_id, 256) && page_query(self.page.as_ref())
    }
}

impl Valid for DirectoryGroup {
    fn valid(&self) -> bool {
        nonempty(&self.external_id, 256) && nonempty(&self.name, 256)
    }
}

impl Valid for GroupPage {
    fn valid(&self) -> bool {
        page_result(&self.next_cursor, &self.groups)
    }
}

impl Valid for ListGroupMembersRequest {
    fn valid(&self) -> bool {
        nonempty(&self.organization_id, 256)
            && nonempty(&self.group_id, 256)
            && page_query(self.page.as_ref())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use tokio::net::TcpListener;
    use tokio_stream::wrappers::TcpListenerStream;
    use wire::identity::Capabilities;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn removal_distinguishes_refusal_and_read_failures_from_uncertain_writes() {
        let refusal = status(Error::VerifiedAccount);
        assert_eq!(refusal.code(), tonic::Code::FailedPrecondition);
        assert_eq!(
            refusal.metadata().get("spitzli-reason").unwrap(),
            "verified_account"
        );
        for (failure, expected) in [
            (refusal, Error::VerifiedAccount),
            (status(Error::ForeignAccount), Error::ForeignAccount),
            (status(Error::Stale), Error::Stale),
            (
                encode::<OrganizationAccountRemoval>(Err(Error::Unavailable), true, None)
                    .unwrap_err(),
                Error::Unavailable,
            ),
            (Status::unavailable("connection lost"), Error::Uncertain),
            (Status::aborted("aborted"), Error::Uncertain),
            (Status::deadline_exceeded("timeout"), Error::Uncertain),
        ] {
            assert_eq!(
                decode::<OrganizationAccountRemoval>(Err(failure), true, None),
                Err(expected)
            );
        }
    }

    #[derive(Clone, Default)]
    struct Fixture {
        reads: Arc<AtomicUsize>,
        attempts: Arc<AtomicUsize>,
    }

    impl Provider for Fixture {
        fn describe(&self) -> Call<'_, Description> {
            Box::pin(async {
                self.reads.fetch_add(1, Ordering::Relaxed);
                Ok(Description {
                    contract: CONTRACT.into(),
                    name: "test-identity".into(),
                    oidc_issuer: "https://sso.example.test/realms/cloud".into(),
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
                    removal_guard: true,
                })
            })
        }

        fn remove_organization_account(
            &self,
            input: RemoveOrganizationAccountRequest,
        ) -> Call<'_, OrganizationAccountRemoval> {
            Box::pin(async move {
                if input.provisioning_key == "foreign" {
                    return Err(Error::ForeignAccount);
                }
                if !input.allow_verified_accounts {
                    return Err(Error::VerifiedAccount);
                }
                Ok(OrganizationAccountRemoval {
                    external_organization_id: "managed-21".into(),
                    removed: true,
                })
            })
        }

        fn list_organizations(&self, _: ListOrganizationsRequest) -> Call<'_, OrganizationPage> {
            Box::pin(async {
                self.reads.fetch_add(1, Ordering::Relaxed);
                Ok(OrganizationPage {
                    organizations: Vec::new(),
                    next_cursor: String::new(),
                })
            })
        }

        fn get_organization(&self, _: OrganizationRef) -> Call<'_, ExternalOrganization> {
            Box::pin(async {
                Ok(ExternalOrganization {
                    external_id: "managed-21".into(),
                    name: "Cloud Demo".into(),
                    active: true,
                    ..Default::default()
                })
            })
        }

        fn ensure_organization(
            &self,
            input: EnsureOrganizationRequest,
        ) -> Call<'_, ExternalOrganization> {
            Box::pin(async move {
                self.attempts.fetch_add(1, Ordering::Relaxed);
                match (input.provisioning_key.as_str(), input.name.as_str()) {
                    ("cloud-org-21", "Cloud Demo") => Ok(ExternalOrganization {
                        external_id: "managed-21".into(),
                        name: input.name,
                        active: true,
                        ..Default::default()
                    }),
                    ("cloud-org-21", _) => Err(Error::Conflict),
                    _ => Err(Error::Unavailable),
                }
            })
        }
    }

    fn ensure(key: &str, name: &str, request_id: char) -> EnsureOrganizationRequest {
        EnsureOrganizationRequest {
            provisioning_key: key.into(),
            name: name.into(),
            context: Some(RequestContext {
                request_id: request_id.to_string().repeat(32),
            }),
        }
    }

    #[tokio::test]
    async fn guarded_removal_round_trips_over_grpc() -> anyhow::Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let remote = Remote::new(format!("http://{}", listener.local_addr()?), TOKEN)?;
        let server = tokio::spawn(
            tonic::transport::Server::builder()
                .add_service(Grpc::new(Fixture::default(), TOKEN)?.into_service())
                .serve_with_incoming(TcpListenerStream::new(listener)),
        );
        for (key, allow, expected) in [
            ("invite", false, Err(Error::VerifiedAccount)),
            ("invite", true, Ok(true)),
            ("foreign", true, Err(Error::ForeignAccount)),
        ] {
            assert!(
                remote
                    .check_organization_account_invitations(DescribeRequest {})
                    .await?
                    .removal_guard
            );
            let result = remote
                .remove_organization_account(RemoveOrganizationAccountRequest {
                    provisioning_key: key.into(),
                    context: Some(RequestContext {
                        request_id: "a".repeat(32),
                    }),
                    allow_verified_accounts: allow,
                })
                .await;
            assert_eq!(result.map(|value| value.removed), expected);
        }
        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn private_rpc_authenticates_validates_and_does_not_retry_writes() -> anyhow::Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let endpoint = format!("http://{}", listener.local_addr()?);
        let fixture = Fixture::default();
        let server = tokio::spawn(
            tonic::transport::Server::builder()
                .add_service(Grpc::new(fixture.clone(), TOKEN)?.into_service())
                .serve_with_incoming(TcpListenerStream::new(listener)),
        );

        let unauthorized = Remote::new(endpoint.clone(), &"a".repeat(32))?;
        assert_eq!(
            unauthorized.describe().await.unwrap_err(),
            Error::Unavailable
        );
        assert_eq!(fixture.reads.load(Ordering::Relaxed), 0);

        let remote = Remote::new(endpoint.clone(), TOKEN)?;
        let description = remote.describe().await?;
        assert_eq!(
            description.oidc_issuer,
            "https://sso.example.test/realms/cloud"
        );
        assert!(description.capabilities.unwrap().organization_provisioning);
        assert_eq!(remote.catalog().await.unwrap_err(), Error::Unsupported);

        // A caller bypassing the SDK still encounters server-side validation.
        let mut raw = IdentityProviderClient::connect(endpoint).await?;
        let mut invalid = Request::new(ListOrganizationsRequest {
            page: Some(PageRequest {
                cursor: String::new(),
                limit: MAX_PAGE_SIZE + 1,
            }),
        });
        invalid
            .metadata_mut()
            .insert("authorization", authorization(TOKEN)?);
        assert_eq!(
            raw.list_organizations(invalid).await.unwrap_err().code(),
            tonic::Code::InvalidArgument
        );
        assert_eq!(fixture.reads.load(Ordering::Relaxed), 1);
        assert_eq!(
            remote
                .get_organization(OrganizationRef {
                    external_id: "managed-22".into(),
                })
                .await
                .unwrap_err(),
            Error::Unavailable
        );

        let assigned = remote
            .ensure_organization(ensure("cloud-org-21", "Cloud Demo", 'a'))
            .await?;
        let replayed = remote
            .ensure_organization(ensure("cloud-org-21", "Cloud Demo", 'b'))
            .await?;
        assert_eq!(assigned.external_id, replayed.external_id);
        assert_eq!(
            remote
                .ensure_organization(ensure("cloud-org-21", "Other Organization", 'c'))
                .await
                .unwrap_err(),
            Error::Conflict
        );
        assert_eq!(
            remote
                .ensure_organization(ensure("cloud-org-22", "Unknown Outcome", 'd'))
                .await
                .unwrap_err(),
            Error::Uncertain
        );
        assert_eq!(fixture.attempts.load(Ordering::Relaxed), 4);
        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn only_bare_tls_and_loopback_origins_are_accepted() {
        for endpoint in [
            "http://example.test:443",
            "http://localhost:9000",
            "http://127.0.0.1:9000/tenant",
            "http://127.0.0.1:9000/?x=y",
            "http://127.0.0.1:9000/#fragment",
            "https://user@example.test",
        ] {
            assert!(Remote::new(endpoint.into(), TOKEN).is_err(), "{endpoint}");
        }
        assert!(Remote::new("http://[::1]:9000".into(), TOKEN).is_ok());
        assert!(Remote::new("http://127.0.0.1:9000".into(), "short").is_err());
    }

    #[test]
    fn contract_is_separate_from_public_cloud_descriptor() {
        let package = b"spitzli.provider.identity.v1";
        assert!(
            wire::IDENTITY_DESCRIPTORS
                .windows(package.len())
                .any(|window| window == package)
        );
        assert!(
            !wire::DESCRIPTORS
                .windows(package.len())
                .any(|window| window == package)
        );
    }
}
