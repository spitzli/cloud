use std::{env, fs, time::Duration};

use anyhow::{Context, ensure};
use rmcp::{
    model::{CallToolRequestParams, ErrorCode, JsonObject, ProtocolVersion},
    service::{ClientLifecycleMode, ClientServiceExt, ServiceError},
    transport::streamable_http_client::{
        StreamableHttpClientTransport, StreamableHttpClientTransportConfig,
    },
};
use serde_json::json;

const TOOL: &str = "example_projectstatus_v1_status";

fn read(project: String) -> CallToolRequestParams {
    CallToolRequestParams::new(TOOL).with_arguments(JsonObject::from_iter([(
        "project".into(),
        json!({"value": project}),
    )]))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mode = env::args().nth(1).context("specify visible or hidden")?;
    ensure!(
        matches!(mode.as_str(), "visible" | "hidden"),
        "unknown MCP qualification mode"
    );
    let visible = mode == "visible";
    let origin = reqwest::Url::parse(&env::var("TEST_ORIGIN")?)?;
    ensure!(
        origin.scheme() == "https"
            && origin.host_str() == Some("127.0.0.1")
            && origin.port().is_some(),
        "use the local TLS sandbox"
    );
    let ca = reqwest::Certificate::from_pem(&fs::read(env::var("TEST_CA")?)?)?;
    let http = reqwest::Client::builder()
        .tls_certs_only([ca])
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()?;
    let config = StreamableHttpClientTransportConfig::with_uri(origin.join("/mcp")?.to_string())
        .auth_header(env::var("TEST_MCP_TOKEN")?);
    let transport = StreamableHttpClientTransport::with_client(http, config);
    let client = ()
        .serve_with_lifecycle(
            transport,
            ClientLifecycleMode::Discover {
                preferred_versions: vec![ProtocolVersion::V_2026_07_28],
            },
        )
        .await?;
    ensure!(
        client
            .peer_info()
            .is_some_and(|peer| peer.protocol_version == ProtocolVersion::V_2026_07_28),
        "unexpected MCP negotiation result"
    );
    let catalog = client.list_tools(None).await?;
    let tool = catalog.tools.iter().find(|tool| tool.name == TOOL);
    ensure!(
        tool.is_some() == visible,
        "MCP discovery did not match the grant"
    );
    let result = client.call_tool(read(env::var("TEST_PROJECT")?)).await;
    if let Some(tool) = tool {
        ensure!(
            tool.output_schema.is_some(),
            "extension output schema is absent"
        );
        let result = result?;
        ensure!(
            result.is_error != Some(true)
                && result.structured_content == Some(json!({"status":"ready"})),
            "extension read failed"
        );
        let request_id = result
            .meta
            .as_ref()
            .and_then(|meta| meta.0.get("requestId"))
            .and_then(serde_json::Value::as_str)
            .context("missing extension request ID")?;
        ensure!(
            request_id.len() == 32
                && request_id
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')),
            "invalid extension request ID"
        );
        let foreign = client.call_tool(read(env::var("TEST_NEIGHBOR")?)).await?;
        ensure!(
            foreign.is_error == Some(true)
                && foreign
                    .structured_content
                    .as_ref()
                    .and_then(|value| value.pointer("/error/code"))
                    == Some(&json!("FAILURE_CODE_FORBIDDEN")),
            "MCP extension exposed a foreign project"
        );
        println!("{request_id}");
    } else {
        ensure!(
            matches!(result, Err(ServiceError::McpError(error))
            if error.code == ErrorCode::INVALID_PARAMS && error.message == "Unknown tool"),
            "private extension was callable without the required grant and scope"
        );
    }
    client.cancel().await?;
    Ok(())
}
