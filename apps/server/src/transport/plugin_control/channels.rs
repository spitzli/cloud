use super::*;
use axum::{
    body::Body,
    extract::{
        Request as HttpRequest,
        ws::{Message as Ws, WebSocketUpgrade},
    },
};
use rmcp::{
    ErrorData, RoleServer, ServerHandler,
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, Implementation, ListToolsResult,
        PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
    },
    service::RequestContext,
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use tonic::{Request, Response as RpcReply, Status as RpcError, codegen::Service};
use tower::ServiceExt;
use wire::plugin_control::{
    CatalogRequest, CatalogResponse, DispatchRequest, DispatchResponse,
    operator_gateway_server::{OperatorGateway, OperatorGatewayServer},
};

const BASE: &str = "/v1/operator/plugin-control";
const MAX: usize = 131072;

fn shape(method: &str) -> Value {
    let mut properties = json!({"revision":{"type":"integer","minimum":0},"operationId":{"type":"string","pattern":"^[a-f0-9]{32}$"}});
    let p = properties.as_object_mut().unwrap();
    if matches!(method, "install" | "upgrade") {
        p.insert(
            "digest".into(),
            json!({"type":"string","pattern":"^[a-f0-9]{64}$"}),
        );
    }
    let strings = json!({"type":"array","items":{"type":"string"},"uniqueItems":true});
    match method {
        "configure" | "upgrade" => {
            p.insert("settings".into(), json!({"type":"object"}));
            p.insert(
                "secrets".into(),
                json!({"type":"object","additionalProperties":{"type":"string"}}),
            );
        }
        "bind" => {
            p.insert(
                "dependencies".into(),
                json!({"type":"object","additionalProperties":strings}),
            );
        }
        "activate" => {
            p.insert("grants".into(), strings);
        }
        "invoke" => {
            p.insert("action".into(), json!({"type":"string"}));
            p.insert("input".into(), json!({"type":"object"}));
        }
        _ => {}
    }
    let keys = p.keys().cloned().collect::<Vec<_>>();
    json!({"type":"object","additionalProperties":false,"required":keys,"properties":properties})
}
pub async fn openapi(State(admin): State<Admin>, headers: HeaderMap) -> Outcome<Json<Value>> {
    let catalog = catalog_for(&admin, &headers).await?;
    let mut paths = json!({});
    let responses = json!({"200":{"description":"Authorized reply"},"default":{"description":"Request rejected"}});
    paths[format!("{BASE}/catalog")] =
        json!({"get":{"operationId":"plugin_catalog","responses":responses}});
    for method in METHODS {
        let mut parameters = vec![
            json!({"name":"installation","in":"path","required":true,"schema":{"type":"string","pattern":"^[1-9][0-9]{0,18}$"}}),
        ];
        if !matches!(method, "invoke" | "diagnostics") {
            parameters.push(json!({"name":"x-spitzli-step-up","in":"header","required":true,"schema":{"type":"string","format":"password"}}))
        }
        paths[format!("{BASE}/{{installation}}/{method}")] = json!({"post":{"operationId":format!("plugin_{method}"),"parameters":parameters,"requestBody":{"required":true,"content":{"application/json":{"schema":shape(method)}}},"responses":responses}});
    }
    let actions=catalog["items"].as_array().ok_or(DOWN)?.iter().map(|item|json!({"id":item["id"],"actions":item["actions"],"settingsSchema":item["settingsSchema"]})).collect::<Vec<_>>();
    Ok(Json(
        json!({"openapi":"3.1.0","info":{"title":"Private plugin control","version":"1.0.0"},"components":{"securitySchemes":{"operator":{"type":"http","scheme":"bearer"}}},"security":[{"operator":[]}],"paths":paths,"x-spitzli-installations":actions}),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Frame {
    id: String,
    method: String,
    installation_id: Option<String>,
    request: Option<Value>,
}
pub async fn socket(
    State(admin): State<Admin>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Outcome<Response> {
    staff(&admin, &headers).await?;
    Ok(ws
        .max_message_size(MAX)
        .max_frame_size(MAX)
        .on_upgrade(move |mut stream| async move {
            while let Ok(Some(Ok(frame))) =
                tokio::time::timeout(Duration::from_secs(180), stream.recv()).await
            {
                let text = match frame {
                    Ws::Text(t) => t,
                    Ws::Ping(_) | Ws::Pong(_) => continue,
                    _ => break,
                };
                let Ok(cmd) = serde_json::from_str::<Frame>(&text) else {
                    break;
                };
                if cmd.id.is_empty() || cmd.id.len() > 128 {
                    break;
                }
                let result = match (cmd.method.as_str(), cmd.installation_id, cmd.request) {
                    ("catalog", None, None) => catalog_for(&admin, &headers).await,
                    (method, Some(id), Some(body)) => {
                        dispatch(&admin, &headers, &id, method, body).await
                    }
                    _ => Err(BAD),
                };
                let reply = match result {
                    Ok(data) => json!({"id":cmd.id,"result":data}),
                    Err(code) => json!({"id":cmd.id,"error":{"status":code.as_u16()}}),
                };
                if stream
                    .send(Ws::Text(reply.to_string().into()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }))
}
#[derive(Clone)]
struct Client {
    admin: Admin,
    headers: HeaderMap,
}
fn rpc_error(status: Status) -> RpcError {
    match status {
        Status::UNAUTHORIZED => RpcError::unauthenticated("staff required"),
        DENY => RpcError::permission_denied("not authorized"),
        MISSING => RpcError::not_found("missing installation or action"),
        CONFLICT => RpcError::failed_precondition("state changed"),
        DOWN => RpcError::unavailable("service unavailable"),
        _ => RpcError::invalid_argument("invalid plugin operation"),
    }
}
#[tonic::async_trait]
impl OperatorGateway for Client {
    async fn catalog(
        &self,
        _: Request<CatalogRequest>,
    ) -> Result<RpcReply<CatalogResponse>, RpcError> {
        let value = catalog_for(&self.admin, &self.headers)
            .await
            .map_err(rpc_error)?;
        Ok(RpcReply::new(CatalogResponse {
            catalog_json: serde_json::to_vec(&value).map_err(|_| rpc_error(DOWN))?,
        }))
    }
    async fn dispatch(
        &self,
        r: Request<DispatchRequest>,
    ) -> Result<RpcReply<DispatchResponse>, RpcError> {
        let r = r.into_inner();
        let v = serde_json::from_slice(&r.request_json).map_err(|_| rpc_error(BAD))?;
        let result = dispatch(&self.admin, &self.headers, &r.installation_id, &r.method, v)
            .await
            .map_err(rpc_error)?;
        Ok(RpcReply::new(DispatchResponse {
            result_json: serde_json::to_vec(&result).map_err(|_| rpc_error(DOWN))?,
        }))
    }
}
pub async fn grpc(State(admin): State<Admin>, req: HttpRequest) -> Response {
    if req.version() != axum::http::Version::HTTP_2
        || !req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| {
                matches!(
                    s.split(';').next(),
                    Some("application/grpc" | "application/grpc+proto")
                )
            })
    {
        return Status::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let service = Client {
        headers: req.headers().clone(),
        admin,
    };
    let Ok(response) = OperatorGatewayServer::new(service)
        .max_decoding_message_size(MAX)
        .call(req)
        .await;
    response.into_response()
}
fn tools_for(catalog: &Value) -> Vec<Tool> {
    let mut tools = vec![Tool::new(
        "plugin_catalog",
        "List approved private plugin installations.",
        json!({"type":"object","properties":{},"additionalProperties":false})
            .as_object()
            .unwrap()
            .clone(),
    )];
    for method in METHODS {
        let mut spec = shape(method);
        spec["properties"]["installationId"] =
            json!({"type":"string","pattern":"^[1-9][0-9]{0,18}$"});
        spec["required"]
            .as_array_mut()
            .unwrap()
            .push(json!("installationId"));
        tools.push(Tool::new(
            format!("plugin_{method}"),
            format!("Operator plugin {method}"),
            spec.as_object().unwrap().clone(),
        ));
    }
    for item in catalog["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v["state"] == "active" && v["callable"] == true)
    {
        let Some(id) = item["id"].as_str() else {
            continue;
        };
        for a in item["actions"].as_array().into_iter().flatten() {
            if !item["grants"]
                .as_array()
                .is_some_and(|g| g.contains(&a["permission"]))
            {
                continue;
            }
            let name = a["name"].as_str().unwrap_or_default();
            let mut spec = shape("invoke");
            spec["properties"].as_object_mut().unwrap().remove("action");
            spec["required"] = json!(["operationId", "revision", "input"]);
            let mut schema = a["inputSchema"].clone();
            if let Some(defs) = schema.as_object_mut().and_then(|o| o.remove("$defs")) {
                spec["$defs"] = defs;
            }
            spec["properties"]["input"] = schema;
            tools.push(Tool::new(
                format!("plugin.{id}.{name}"),
                format!("Invoke {name} for installation {id}"),
                spec.as_object().unwrap().clone(),
            ));
        }
    }
    tools
}
#[derive(Clone)]
struct Tools {
    client: Client,
    catalog: Arc<Value>,
}
impl ServerHandler for Tools {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build()).with_server_info(
            Implementation::new("spitzli-operator-plugins", env!("CARGO_PKG_VERSION")),
        )
    }
    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(tools_for(&self.catalog)))
    }
    fn get_tool(&self, name: &str) -> Option<Tool> {
        tools_for(&self.catalog)
            .into_iter()
            .find(|t| t.name == name)
    }
    async fn call_tool(
        &self,
        req: CallToolRequestParams,
        _: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let invalid = || ErrorData::invalid_params("Unknown tool or invalid input", None);
        self.get_tool(&req.name).ok_or_else(invalid)?;
        let mut args = req.arguments.unwrap_or_default();
        if req.name == "plugin_catalog" && args.is_empty() {
            return Ok(CallToolResult::structured((*self.catalog).clone()).into());
        }
        let (method, id) = if let Some(action) = req.name.strip_prefix("plugin.") {
            let (id, action) = action.split_once('.').ok_or_else(invalid)?;
            if args.insert("action".into(), json!(action)).is_some() {
                return Err(invalid());
            }
            ("invoke", id.to_owned())
        } else {
            let id = args
                .remove("installationId")
                .and_then(|v| v.as_str().map(String::from))
                .ok_or_else(invalid)?;
            (req.name.strip_prefix("plugin_").ok_or_else(invalid)?, id)
        };
        let response = match dispatch(
            &self.client.admin,
            &self.client.headers,
            &id,
            method,
            Value::Object(args),
        )
        .await
        {
            Ok(value) => CallToolResult::structured(value),
            Err(code) => CallToolResult::structured_error(json!({"status":code.as_u16()})),
        };
        Ok(response.into())
    }
}
pub async fn mcp(State(admin): State<Admin>, req: HttpRequest) -> Outcome<Response> {
    let catalog = Arc::new(catalog_for(&admin, req.headers()).await?);
    let tools = Tools {
        client: Client {
            admin,
            headers: req.headers().clone(),
        },
        catalog,
    };
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .with_max_request_body_bytes(MAX);
    let server = StreamableHttpService::new(
        move || Ok(tools.clone()),
        Arc::new(LocalSessionManager::default()),
        config,
    );
    server
        .oneshot(req)
        .await
        .map(|response| response.map(Body::new))
        .map_err(|_| DOWN)
}
