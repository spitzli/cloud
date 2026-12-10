use std::{borrow::Cow, sync::Arc};

use axum::{
    Json, Router,
    body::Body,
    extract::State,
    http::{HeaderValue, Request, header},
    response::{IntoResponse, Response},
    routing::{any, get},
};
use rmcp::{
    ErrorData, RoleServer, ServerHandler, ServiceExt,
    model::*,
    service::RequestContext,
    transport::{
        io::stdio,
        streamable_http_server::{
            StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
        },
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt as _;
use wire::{BINDINGS, MCP_VERSION, Method, VERSION, cloud};

use crate::{
    application::api::Api,
    domain::Error,
    extension::Dispatcher,
    identity::{Actor, Identity},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Catalog {
    protocol_version: String,
    tools: Vec<Tool>,
}

#[derive(Clone)]
struct Mcp {
    api: Api,
    extensions: Arc<[Arc<Dispatcher>]>,
    identity: Identity,
    origin: Arc<str>,
    host: Arc<str>,
    tools: Arc<Vec<ToolSchema>>,
    sessions: Arc<LocalSessionManager>,
}

#[derive(Clone)]
struct Handler {
    api: Api,
    extensions: Arc<[Arc<Dispatcher>]>,
    actor: Actor,
    tools: Arc<Vec<ToolSchema>>,
}

struct ToolSchema {
    tool: Tool,
    input: jsonschema::Validator,
}

fn load_tools() -> anyhow::Result<Arc<Vec<ToolSchema>>> {
    let catalog: Catalog = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/reference/mcp.json"
    )))?;
    anyhow::ensure!(
        catalog.protocol_version == MCP_VERSION,
        "MCP protocol artifact is out of sync"
    );
    anyhow::ensure!(
        catalog.tools.len() == BINDINGS.len()
            && BINDINGS
                .iter()
                .all(|binding| catalog.tools.iter().any(|tool| tool.name == binding.tool)),
        "MCP tool artifact is out of sync"
    );
    let mut schemas = Vec::new();
    for tool in catalog.tools {
        let input = jsonschema::validator_for(&Value::Object((*tool.input_schema).clone()))
            .map_err(|error| anyhow::anyhow!("invalid MCP schema: {error}"))?;
        schemas.push(ToolSchema { tool, input });
    }
    Ok(Arc::new(schemas))
}

pub fn router(
    api: Api,
    identity: Identity,
    origin: String,
    host: String,
    extensions: Arc<[Arc<Dispatcher>]>,
) -> anyhow::Result<Router> {
    Ok(Router::new()
        .route("/mcp", any(http))
        .route("/.well-known/oauth-protected-resource/mcp", get(metadata))
        .with_state(Mcp {
            api,
            extensions,
            identity,
            origin: origin.into(),
            host: host.into(),
            tools: load_tools()?,
            sessions: Arc::new(LocalSessionManager::default()),
        }))
}

async fn metadata(State(state): State<Mcp>) -> Json<Value> {
    let mut scopes: Vec<_> = BINDINGS.iter().map(|binding| binding.action).collect();
    scopes.sort_unstable();
    scopes.dedup();
    if state.identity.mcp_delegated() {
        scopes.retain(|scope| *scope == "apps.read");
    }
    Json(json!({
        "resource": format!("{}/mcp", state.origin),
        "authorization_servers": [state.identity.issuer()],
        "bearer_methods_supported": ["header"],
        "scopes_supported": scopes,
    }))
}

async fn http(
    State(state): State<Mcp>,
    request: Request<Body>,
) -> crate::transport::http::HttpResult<Response> {
    let actor = match state.identity.header(request.headers(), true).await {
        Ok(actor) => actor,
        Err(error) if error.code == cloud::FailureCode::Unauthenticated => {
            let mut response = super::http::HttpError(error).into_response();
            let challenge = HeaderValue::from_str(&format!(
                "Bearer resource_metadata=\"{}/.well-known/oauth-protected-resource/mcp\"",
                state.origin,
            ))
            .map_err(|_| cloud::FailureCode::Unavailable)?;
            response
                .headers_mut()
                .insert(header::WWW_AUTHENTICATE, challenge);
            return Ok(response);
        }
        Err(error) => return Err(error.into()),
    };
    state.api.validate_mcp_actor(&actor).await?;
    let handler = Handler {
        api: state.api,
        extensions: state.extensions,
        actor,
        tools: state.tools,
    };
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .with_stateless_protocol_metadata_required(true)
        .with_max_request_body_bytes(16_384)
        .with_allowed_hosts([state.host.to_string()])
        .with_allowed_origins([state.origin.to_string()]);
    let service = StreamableHttpService::new(move || Ok(handler.clone()), state.sessions, config);
    let response = service
        .oneshot(request)
        .await
        .map_err(|_| cloud::FailureCode::Unavailable)?;
    let mut response = response.map(Body::new);
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

pub async fn stdio_session(
    api: Api,
    identity: Identity,
    token: &str,
    extensions: Arc<[Arc<Dispatcher>]>,
) -> anyhow::Result<()> {
    let actor = identity
        .bearer(Some(&format!("Bearer {token}")), true)
        .await?;
    api.validate_mcp_actor(&actor).await?;
    let handler = Handler {
        api,
        extensions,
        actor,
        tools: load_tools()?,
    };
    handler.serve(stdio()).await?.waiting().await?;
    Ok(())
}

impl ServerHandler for Handler {
    fn supported_protocol_versions(&self) -> Cow<'static, [ProtocolVersion]> {
        Cow::Borrowed(&[ProtocolVersion::V_2026_07_28])
    }

    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(
            ServerCapabilities::builder()
                .enable_tools()
                .enable_resources()
                .build(),
        )
        .with_protocol_version(ProtocolVersion::V_2026_07_28)
        .with_server_info(Implementation::new("spitzli-cloud", VERSION))
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> std::result::Result<ListToolsResult, ErrorData> {
        let mut tools = Vec::new();
        for schema in &*self.tools {
            let tool = &schema.tool;
            let Some(binding) = BINDINGS.iter().find(|binding| binding.tool == tool.name) else {
                continue;
            };
            if matches!(binding.method, Method::QueueAppBuild | Method::GetAppBuild)
                && !self.api.builds_enabled()
            {
                continue;
            }
            if self
                .api
                .discover(&self.actor, binding.action)
                .await
                .map_err(mcp_error)?
            {
                tools.push(tool.clone());
            }
        }
        for extension in self.extensions.iter() {
            if extension.discover(&self.actor).await.map_err(mcp_error)? {
                tools.push(extension.tool().clone());
            }
        }
        Ok(ListToolsResult::with_all_items(tools))
    }

    fn get_tool(&self, name: &str) -> Option<Tool> {
        self.tools
            .iter()
            .find(|schema| schema.tool.name == name)
            .map(|schema| schema.tool.clone())
            .or_else(|| {
                self.extensions
                    .iter()
                    .find(|extension| {
                        !extension.is_private()
                            && extension.tool().name == name
                            && self.actor.permits(extension.action())
                    })
                    .map(|extension| extension.tool().clone())
            })
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _: RequestContext<RoleServer>,
    ) -> std::result::Result<CallToolResponse, ErrorData> {
        if let Some(extension) = self
            .extensions
            .iter()
            .find(|extension| extension.tool().name == request.name)
        {
            if extension.conceals_from(Some(&self.actor)).await {
                return Err(ErrorData::invalid_params("Unknown tool", None));
            }
            let (request_id, result) = extension
                .invoke_json(
                    &self.actor,
                    "mcp",
                    Value::Object(request.arguments.unwrap_or_default()),
                    false,
                )
                .await
                .map_err(mcp_error)?;
            let reply = match result {
                Ok(output) => CallToolResult::structured(output),
                Err(error) => CallToolResult::structured_error(json!({"error":error.wire()})),
            };
            return Ok(reply
                .with_meta(Some(MetaObject(JsonObject::from_iter([(
                    "requestId".into(),
                    json!(request_id),
                )]))))
                .into());
        }
        let binding = BINDINGS
            .iter()
            .find(|binding| binding.tool == request.name)
            .ok_or_else(|| ErrorData::invalid_params("Unknown tool", None))?;
        let schema = self
            .tools
            .iter()
            .find(|schema| schema.tool.name == request.name)
            .ok_or_else(|| ErrorData::internal_error("Tool schema unavailable", None))?;
        let input = Value::Object(request.arguments.unwrap_or_default());
        if !schema.input.is_valid(&input) {
            let error = Error::invalid("arguments");
            return Ok(CallToolResult::structured_error(json!({"error":error.wire()})).into());
        }
        let Value::Object(mut input) = input else {
            return Err(ErrorData::invalid_params("Expected arguments object", None));
        };
        let key = input.remove("idempotencyKey");
        let result = self
            .api
            .json(
                &self.actor,
                binding.method,
                key.as_ref().and_then(Value::as_str),
                Value::Object(input),
            )
            .await;
        Ok(match result {
            Ok(output) => CallToolResult::structured(output),
            Err(error) => CallToolResult::structured_error(json!({"error":error.wire()})),
        }
        .into())
    }

    async fn list_resources(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> std::result::Result<ListResourcesResult, ErrorData> {
        Ok(ListResourcesResult::default())
    }

    async fn list_resource_templates(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> std::result::Result<ListResourceTemplatesResult, ErrorData> {
        if !self
            .api
            .discover(&self.actor, "apps.read")
            .await
            .map_err(mcp_error)?
        {
            return Ok(ListResourceTemplatesResult::default());
        }
        let template = ResourceTemplate::new(
            "spitzli://projects/{project}/operations/{operation}",
            "Operation",
        );
        Ok(ListResourceTemplatesResult::with_all_items(vec![template]))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _: RequestContext<RoleServer>,
    ) -> std::result::Result<ReadResourceResponse, ErrorData> {
        let uri = request.uri;
        let invalid = || ErrorData::invalid_params("Invalid operation URI", None);
        let path = uri
            .strip_prefix("spitzli://projects/")
            .ok_or_else(invalid)?;
        let (project, operation) = path.split_once("/operations/").ok_or_else(invalid)?;
        let result = self
            .api
            .operation(
                &self.actor,
                cloud::GetOperationRequest {
                    project: Some(cloud::ProjectId {
                        value: project.into(),
                    }),
                    operation: Some(cloud::OperationId {
                        value: operation.into(),
                    }),
                },
            )
            .await
            .map_err(mcp_error)?;
        let json = serde_json::to_string(&result)
            .map_err(|_| ErrorData::internal_error("Encoding failed", None))?;
        Ok(ReadResourceResult::new(vec![
            ResourceContents::text(json, uri).with_mime_type("application/json"),
        ])
        .into())
    }
}

fn mcp_error(error: Error) -> ErrorData {
    ErrorData::invalid_params(error.to_string(), serde_json::to_value(error.wire()).ok())
}
