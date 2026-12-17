use std::{net::SocketAddr, time::Duration};

use m5_project_status_provider::contract::{
    GetStatusRequest, GetStatusResponse, ProjectStatusConfiguration,
    project_status_server::{ProjectStatus, ProjectStatusServer},
};
use plugin_server::{PluginServer, shutdown_signal};
use prost::Message as _;
use tonic::{Request, Response, Status};

struct StatusProvider {
    status: String,
    delay: Duration,
}

#[tonic::async_trait]
impl ProjectStatus for StatusProvider {
    async fn get_status(
        &self,
        request: Request<GetStatusRequest>,
    ) -> Result<Response<GetStatusResponse>, Status> {
        tracing::info!("project status request received");
        let metadata = request.metadata();
        let request_id = metadata
            .get("x-request-id")
            .and_then(|value| value.to_str().ok())
            .filter(|value| {
                value.len() == 32
                    && value
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            })
            .ok_or_else(|| Status::invalid_argument("invalid request ID"))?
            .to_owned();
        let settings = metadata
            .get_bin("spitzli-extension-config-bin")
            .map(|encoded| {
                let bytes = encoded
                    .to_bytes()
                    .map_err(|_| Status::invalid_argument("invalid configuration encoding"))?;
                ProjectStatusConfiguration::decode(bytes)
                    .map_err(|_| Status::invalid_argument("invalid configuration"))
            })
            .transpose()?;
        let project = request
            .into_inner()
            .project
            .and_then(|project| wire::id::parse(&project.value))
            .ok_or_else(|| Status::invalid_argument("invalid project ID"))?;
        tracing::info!(request_id, project, outcome = "ok", "project status read");
        tokio::time::sleep(self.delay).await;
        Ok(Response::new(GetStatusResponse {
            status: settings
                .map(|settings| settings.status_label)
                .filter(|status| !status.is_empty())
                .unwrap_or_else(|| self.status.clone()),
        }))
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(std::io::stderr)
        .init();
    let address: SocketAddr = std::env::var("PROVIDER_LISTEN")?.parse()?;
    let token = std::env::var("PROVIDER_TOKEN")?;
    let delay = std::env::var("PROVIDER_DELAY_MS")
        .unwrap_or_else(|_| "0".into())
        .parse()?;
    let provider = StatusProvider {
        status: std::env::var("PROVIDER_STATUS").unwrap_or_else(|_| "ready".into()),
        delay: Duration::from_millis(delay),
    };
    PluginServer::bind(address, &token)
        .await?
        .add_service(ProjectStatusServer::new(provider).max_decoding_message_size(16_384))
        .serve(async {
            if let Err(error) = shutdown_signal().await {
                tracing::error!(%error, "plugin shutdown signal failed");
            }
        })
        .await
}
