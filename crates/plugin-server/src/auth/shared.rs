// Shared by the private plugin runtime and its standalone gateway adapter.
use axum::http::{HeaderMap, StatusCode as Status, header};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use prost::Message as _;
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq as _;

pub const HEADER: &str = "spitzli-invocation";
const MAX_CONTEXT: usize = 4096;

pub fn installation() -> Scope {
    Scope {
        target: Some(scope::Target::Installation(InstallationScope {})),
    }
}

fn action_name(value: &str) -> bool {
    value.len() <= 128
        && value.split('.').all(|segment| {
            segment
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_lowercase)
                && segment.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-')
                })
        })
}

fn issuer(value: &str) -> bool {
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    let loopback = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain("localhost")) => true,
        _ => false,
    };
    value.len() <= 2048
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && (url.scheme() == "https" || url.scheme() == "http" && loopback)
        && url.as_str().trim_end_matches('/') == value
}

fn valid_scope(scope: &Scope) -> bool {
    use scope::Target::*;
    match scope.target.as_ref() {
        Some(Installation(_)) => true,
        Some(OrganizationId(id) | WorkspaceId(id) | ProjectId(id) | AppId(id)) => {
            parse_id(id).is_some()
        }
        None => false,
    }
}

fn identity(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value.trim() == value
        && !value.chars().any(char::is_control)
}

fn validate(c: &InvocationContext) -> Result<(), Status> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Status::SERVICE_UNAVAILABLE)?
        .as_secs();
    if c.encoded_len() > MAX_CONTEXT
        || !issuer(&c.issuer)
        || !identity(&c.subject)
        || parse_id(&c.installation_id).is_none()
        || !c.scope.as_ref().is_some_and(valid_scope)
        || !action_name(&c.action)
        || c.expires_at_unix_seconds <= now
        || c.expires_at_unix_seconds > now + 300
        || c.request_id.len() != 32
        || !c
            .request_id
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        || c.operation_id.len() > 128
        || !c
            .operation_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b':' | b'_' | b'-'))
        || c.roles.len() > 32
        || c.roles.iter().any(|r| !identity(r))
        || c.permissions.len() > 64
        || c.permissions.iter().any(|p| !action_name(p))
    {
        return Err(Status::UNAUTHORIZED);
    }
    if !c.permissions.contains(&c.action) {
        return Err(Status::FORBIDDEN);
    }
    Ok(())
}

/// Re-check a previously authenticated context at the point of use, e.g. per
/// WebSocket frame. Callers must derive action and scope from the operation.
pub fn verify(
    c: &InvocationContext,
    installation_id: &str,
    action: &str,
    scope: &Scope,
    write: bool,
) -> Result<(), Status> {
    validate(c)?;
    if c.installation_id != installation_id
        || c.action != action
        || c.scope.as_ref() != Some(scope)
        || (write && c.operation_id.is_empty())
    {
        return Err(Status::FORBIDDEN);
    }
    Ok(())
}

fn decode(bytes: &[u8]) -> Result<InvocationContext, Status> {
    if bytes.len() > MAX_CONTEXT {
        return Err(Status::UNAUTHORIZED);
    }
    let context = InvocationContext::decode(bytes).map_err(|_| Status::UNAUTHORIZED)?;
    validate(&context)?;
    Ok(context)
}

/// Only the dedicated, private gateway may hold this credential. Never reuse
/// an end-user token, a provider token or a generic installation API key.
pub fn authenticate_http(
    headers: &HeaderMap,
    gateway_token: &[u8],
) -> Result<InvocationContext, Status> {
    let mut credentials = headers.get_all(header::AUTHORIZATION).iter();
    let token = credentials
        .next()
        .and_then(|v| v.as_bytes().strip_prefix(b"Bearer "))
        .ok_or(Status::UNAUTHORIZED)?;
    if !(32..=512).contains(&gateway_token.len())
        || credentials.next().is_some()
        || !bool::from(token.ct_eq(gateway_token))
    {
        return Err(Status::UNAUTHORIZED);
    }
    let mut values = headers.get_all(HEADER).iter();
    let value = values.next().ok_or(Status::UNAUTHORIZED)?.as_bytes();
    if values.next().is_some() || value.len() > MAX_CONTEXT.div_ceil(3) * 4 {
        return Err(Status::UNAUTHORIZED);
    }
    let bytes = STANDARD.decode(value).map_err(|_| Status::UNAUTHORIZED)?;
    decode(&bytes)
}

/// Authenticate a service call and bind it to exactly one authorized action.
pub fn require_http(
    headers: &HeaderMap,
    gateway_token: &[u8],
    installation_id: &str,
    action: &str,
    scope: &Scope,
    write: bool,
) -> Result<InvocationContext, Status> {
    let context = authenticate_http(headers, gateway_token)?;
    verify(&context, installation_id, action, scope, write)?;
    Ok(context)
}
