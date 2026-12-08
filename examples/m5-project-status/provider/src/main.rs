use std::{net::SocketAddr, time::Duration};

use m5_project_status_provider::contract::{
    GetStatusRequest, GetStatusResponse, ProjectStatusConfiguration,
    project_status_server::{ProjectStatus, ProjectStatusServer},
};
use prost::Message as _;
use subtle::ConstantTimeEq;
use tonic::{Request, Response, Status};

struct StatusProvider {
    authorization: String,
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
        let authenticated = metadata
            .get("authorization")
            .is_some_and(|value| bool::from(self.authorization.as_bytes().ct_eq(value.as_bytes())));
        if !authenticated {
            return Err(Status::unauthenticated("invalid provider credential"));
        }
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
    anyhow::ensure!(
        address.ip().is_loopback(),
        "bind the project status fixture to a loopback IP"
    );
    let token = std::env::var("PROVIDER_TOKEN")?;
    anyhow::ensure!(
        (32..=512).contains(&token.len()) && token.bytes().all(|byte| byte.is_ascii_graphic()),
        "invalid extension provider token"
    );
    let delay = std::env::var("PROVIDER_DELAY_MS")
        .unwrap_or_else(|_| "0".into())
        .parse()?;
    let provider = StatusProvider {
        authorization: format!("Bearer {token}"),
        status: std::env::var("PROVIDER_STATUS").unwrap_or_else(|_| "ready".into()),
        delay: Duration::from_millis(delay),
    };
    tonic::transport::Server::builder()
        .add_service(ProjectStatusServer::new(provider).max_decoding_message_size(16_384))
        .serve(address)
        .await?;
    Ok(())
}
