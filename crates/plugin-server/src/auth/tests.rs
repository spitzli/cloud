use super::*;
use crate::PluginServer;
use axum::http::HeaderValue;
use tonic::{Code, Response};
use wire::plugin_control::{
    ActionResult, InvokeActionRequest,
    plugin_action_client::PluginActionClient,
    plugin_action_server::{PluginAction, PluginActionServer},
};

const GATEWAY: &str = "gateway-fixture-only-0123456789abcdef";
const PROVIDER: &str = "provider-fixture-only-0123456789abcdef";
const ACTION: &str = "billing.settings.write";
const ID: &str = "9007199254740993";
fn context() -> InvocationContext {
    InvocationContext {
        issuer: "https://identity.example".into(),
        subject: "operator".into(),
        installation_id: ID.into(),
        action: ACTION.into(),
        scope: Some(installation()),
        request_id: "a".repeat(32),
        expires_at_unix_seconds: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 120,
        roles: vec!["operator".into()],
        permissions: vec![ACTION.into()],
        operation_id: "change-123".into(),
    }
}

#[test]
fn http_requires_a_dedicated_authenticated_context() {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer user"),
    );
    headers.insert(header::COOKIE, HeaderValue::from_static("session=fixture"));
    headers.append(HEADER, HeaderValue::from_static("untrusted"));
    headers.append(HEADER, HeaderValue::from_static("untrusted"));
    let ctx = context();
    attach_http(&mut headers, &ctx).unwrap();
    assert!(!headers.contains_key(header::COOKIE));
    assert!(!headers.contains_key(header::AUTHORIZATION));
    assert!(headers[HEADER].is_sensitive());
    assert_eq!(
        authenticate_http(&headers, GATEWAY.as_bytes()),
        Err(Status::UNAUTHORIZED)
    );
    headers.insert(
        header::AUTHORIZATION,
        format!("Bearer {GATEWAY}").parse().unwrap(),
    );
    assert_eq!(
        authenticate_http(&headers, PROVIDER.as_bytes()),
        Err(Status::UNAUTHORIZED)
    );
    assert_eq!(
        require_http(
            &headers,
            GATEWAY.as_bytes(),
            ID,
            ACTION,
            &installation(),
            true
        )
        .unwrap(),
        ctx
    );
    headers.append(HEADER, headers[HEADER].clone());
    assert_eq!(
        authenticate_http(&headers, GATEWAY.as_bytes()),
        Err(Status::UNAUTHORIZED)
    );
    attach_http(&mut headers, &ctx).unwrap();
    for _ in 0..2 {
        headers.append(
            header::AUTHORIZATION,
            format!("Bearer {GATEWAY}").parse().unwrap(),
        );
    }
    assert_eq!(
        authenticate_http(&headers, GATEWAY.as_bytes()),
        Err(Status::UNAUTHORIZED)
    );
}

#[test]
fn roles_are_not_grants_and_context_cannot_change_target() {
    let project = Scope {
        target: Some(scope::Target::ProjectId(ID.into())),
    };
    let mut ctx = context();
    assert_eq!(
        verify(&ctx, ID, ACTION, &project, true),
        Err(Status::FORBIDDEN)
    );
    assert_eq!(
        verify(&ctx, "1", ACTION, &installation(), true),
        Err(Status::FORBIDDEN)
    );
    ctx.permissions.push("billing.settings.read".into());
    assert_eq!(
        verify(&ctx, ID, "billing.settings.read", &installation(), false),
        Err(Status::FORBIDDEN)
    );
    ctx.operation_id.clear();
    assert_eq!(
        verify(&ctx, ID, ACTION, &installation(), true),
        Err(Status::FORBIDDEN)
    );
    ctx.scope = Some(project.clone());
    verify(&ctx, ID, ACTION, &project, false).unwrap();
    ctx.permissions.clear();
    assert_eq!(
        verify(&ctx, ID, ACTION, &project, false),
        Err(Status::FORBIDDEN)
    );
}

#[test]
fn canonical_ids_request_attribution_and_bounded_lifetime() {
    for invalid in ["", "0", "01", "-1", "9223372036854775808"] {
        assert!(
            validate(&InvocationContext {
                installation_id: invalid.into(),
                ..context()
            })
            .is_err()
        );
        assert!(
            validate(&InvocationContext {
                scope: Some(Scope {
                    target: Some(scope::Target::WorkspaceId(invalid.into()))
                }),
                ..context()
            })
            .is_err()
        );
    }
    for ctx in [
        InvocationContext {
            scope: None,
            ..context()
        },
        InvocationContext {
            request_id: "unknown".into(),
            ..context()
        },
        InvocationContext {
            issuer: "http://example.test".into(),
            ..context()
        },
        InvocationContext {
            subject: "".into(),
            ..context()
        },
        InvocationContext {
            expires_at_unix_seconds: 0,
            ..context()
        },
        InvocationContext {
            expires_at_unix_seconds: u64::MAX,
            ..context()
        },
    ] {
        assert_eq!(validate(&ctx), Err(Status::UNAUTHORIZED));
    }
}

struct Service;
#[tonic::async_trait]
impl PluginAction for Service {
    async fn invoke_action(
        &self,
        request: Request<InvokeActionRequest>,
    ) -> Result<Response<ActionResult>, GrpcStatus> {
        assert!(!request.metadata().contains_key("authorization"));
        assert!(!request.metadata().contains_key(GRPC_HEADER));
        let input = request.get_ref();
        let ctx = require(&request, ID, ACTION, &installation(), true)?;
        if input.operation_id != ctx.operation_id
            || input.installation_id != ctx.installation_id
            || input.scope != ctx.scope
            || input.action != ctx.action
        {
            return Err(GrpcStatus::permission_denied("request context mismatch"));
        }
        Ok(Response::new(ActionResult::default()))
    }
}

#[tokio::test]
async fn real_tonic_interceptor_only_accepts_gateway_context() {
    let bind = || PluginServer::bind("127.0.0.1:0".parse().unwrap(), PROVIDER);
    assert!(
        bind()
            .await
            .unwrap()
            .add_gateway_service(PROVIDER, PluginActionServer::new(Service))
            .is_err()
    );
    let server = bind()
        .await
        .unwrap()
        .add_gateway_service(GATEWAY, PluginActionServer::new(Service))
        .unwrap();
    let url = format!("http://{}", server.local_addr().unwrap());
    let (shutdown, rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(server.serve(async {
        let _ = rx.await;
    }));
    let mut client = PluginActionClient::connect(url).await.unwrap();
    let make = |auth: &str, mut ctx: InvocationContext| {
        let mut req = Request::new(InvokeActionRequest {
            action: ACTION.into(),
            scope: Some(installation()),
            installation_id: ID.into(),
            operation_id: "change-123".into(),
            ..Default::default()
        });
        ctx.permissions = vec![ctx.action.clone()];
        attach(&mut req, &ctx).unwrap();
        req.metadata_mut()
            .insert("authorization", format!("Bearer {auth}").parse().unwrap());
        req
    };
    let req = make(GATEWAY, context());
    assert_eq!(
        require(&req, ID, ACTION, &installation(), true)
            .unwrap_err()
            .code(),
        Code::Unauthenticated
    );
    client.invoke_action(req).await.unwrap();
    assert_eq!(
        client
            .invoke_action(make(PROVIDER, context()))
            .await
            .unwrap_err()
            .code(),
        Code::Unauthenticated
    );
    let ctx = InvocationContext {
        action: "billing.settings.read".into(),
        ..context()
    };
    assert_eq!(
        client
            .invoke_action(make(GATEWAY, ctx))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    let ctx = InvocationContext {
        operation_id: "different".into(),
        ..context()
    };
    assert_eq!(
        client
            .invoke_action(make(GATEWAY, ctx))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    shutdown.send(()).unwrap();
    handle.await.unwrap().unwrap();
}
