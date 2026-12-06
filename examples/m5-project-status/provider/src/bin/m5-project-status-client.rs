use std::{env, fs, time::Duration};

use m5_project_status_provider::contract::{
    GetStatusRequest, project_status_client::ProjectStatusClient,
};
use prost::Message;
use serde_json::json;
use tonic::{
    Request,
    metadata::MetadataMap,
    transport::{Certificate, ClientTlsConfig, Endpoint},
};
use wire::cloud::{Failure, ProjectId};

fn request_id(metadata: &MetadataMap) -> Option<&str> {
    metadata
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let project = env::args()
        .nth(1)
        .ok_or_else(|| anyhow::anyhow!("specify the project ID"))?;
    let ca = Certificate::from_pem(fs::read(env::var("TEST_CA")?)?);
    let channel = Endpoint::from_shared(format!("https://{}", env::var("TEST_GRPC_TLS")?))?
        .tls_config(ClientTlsConfig::new().ca_certificate(ca))?
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(8))
        .connect()
        .await?;
    let mut request = Request::new(GetStatusRequest {
        project: Some(ProjectId { value: project }),
    });
    let mut token: tonic::metadata::MetadataValue<_> =
        format!("Bearer {}", env::var("TEST_TOKEN")?).parse()?;
    token.set_sensitive(true);
    request.metadata_mut().insert("authorization", token);
    if let Ok(marker) = env::var("TEST_REQUEST_MARKER") {
        request
            .metadata_mut()
            .insert("x-request-id", marker.parse()?);
    }
    let reply = ProjectStatusClient::new(channel).get_status(request).await;
    let reply = match reply {
        Ok(reply) => {
            json!({"code": 0, "status": reply.get_ref().status, "requestId": request_id(reply.metadata())})
        }
        Err(error) => {
            json!({"code": error.code() as i32, "failure": Failure::decode(error.details()).ok(),
            "requestId": request_id(error.metadata()), "message": error.message()})
        }
    };
    println!("{reply}");
    Ok(())
}
