//! Gateway authorization for private provider calls.
//!
//! The decision is authenticated by a dedicated service credential. Only the
//! Core gateway may hold this credential. An ordinary provider connection does
//! not establish a delegated actor. Never trust a client-supplied context.

use crate::Credential;
use tonic::{Request, Status as GrpcStatus, metadata::MetadataValue, service::Interceptor};
use wire::id::parse as parse_id;
pub use wire::plugin_control::{InstallationScope, InvocationContext, Scope, scope};

include!("auth/shared.rs");

const GRPC_HEADER: &str = "spitzli-invocation-bin";

fn grpc_error(status: Status) -> GrpcStatus {
    match status {
        Status::FORBIDDEN => GrpcStatus::permission_denied("plugin action not granted"),
        Status::SERVICE_UNAVAILABLE => GrpcStatus::unavailable("clock unavailable"),
        _ => GrpcStatus::unauthenticated("invalid plugin invocation"),
    }
}

/// Issue a call only after Core IAM and installation grant checks. Build a
/// fresh outbound request, then supply the gateway credential separately.
pub fn attach<T>(request: &mut Request<T>, context: &InvocationContext) -> Result<(), GrpcStatus> {
    validate(context).map_err(grpc_error)?;
    let metadata = request.metadata_mut();
    metadata.remove("authorization");
    metadata.remove("cookie");
    metadata.remove(HEADER);
    let mut value = MetadataValue::from_bytes(&context.encode_to_vec());
    value.set_sensitive(true);
    metadata.insert_bin(GRPC_HEADER, value);
    Ok(())
}

/// HTTP equivalent of [attach]. Use a new private request and append the
/// gateway credential only after attaching this context.
pub fn attach_http(headers: &mut HeaderMap, context: &InvocationContext) -> Result<(), Status> {
    validate(context)?;
    headers.remove(header::AUTHORIZATION);
    headers.remove(header::COOKIE);
    headers.remove(GRPC_HEADER);
    let mut value = axum::http::HeaderValue::from_str(&STANDARD.encode(context.encode_to_vec()))
        .map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    value.set_sensitive(true);
    headers.insert(HEADER, value);
    Ok(())
}

// The marker is private so generic provider interceptors cannot accidentally
// confer gateway privileges just by forwarding a serialized header.
#[derive(Clone)]
struct Authenticated(InvocationContext);

#[derive(Clone)]
pub(crate) struct Gateway(pub(crate) Credential);

impl Interceptor for Gateway {
    fn call(&mut self, request: Request<()>) -> Result<Request<()>, GrpcStatus> {
        let mut request = self.0.call(request)?;
        let mut values = request.metadata().get_all_bin(GRPC_HEADER).iter();
        let value = values
            .next()
            .ok_or_else(|| grpc_error(Status::UNAUTHORIZED))?;
        if values.next().is_some() || value.as_encoded_bytes().len() > MAX_CONTEXT.div_ceil(3) * 4 {
            return Err(grpc_error(Status::UNAUTHORIZED));
        }
        let bytes = value
            .to_bytes()
            .map_err(|_| grpc_error(Status::UNAUTHORIZED))?;
        let context = decode(&bytes).map_err(grpc_error)?;
        request.metadata_mut().remove_bin(GRPC_HEADER);
        request.extensions_mut().insert(Authenticated(context));
        Ok(request)
    }
}

/// Validate audience, exact action, scope, expiry and presence of a write ID.
/// Only services mounted through PluginServer::add_gateway_service can pass.
pub fn require<'a, T>(
    request: &'a Request<T>,
    installation_id: &str,
    action: &str,
    scope: &Scope,
    write: bool,
) -> Result<&'a InvocationContext, GrpcStatus> {
    let context = &request
        .extensions()
        .get::<Authenticated>()
        .ok_or_else(|| grpc_error(Status::UNAUTHORIZED))?
        .0;
    verify(context, installation_id, action, scope, write).map_err(grpc_error)?;
    Ok(context)
}

#[cfg(test)]
mod tests;
