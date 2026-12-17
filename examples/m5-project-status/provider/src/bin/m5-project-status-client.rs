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

#[derive(Message)]
struct RpcStatusDetails {
    #[prost(message, repeated, tag = "3")]
    details: Vec<prost_types::Any>,
}

fn failure(status: &tonic::Status) -> Option<Failure> {
    let details = RpcStatusDetails::decode(status.details()).ok()?;
    if let Some(detail) = details
        .details
        .iter()
        .find(|detail| detail.type_url.rsplit('/').next() == Some("spitzli.cloud.v1.Failure"))
    {
        return Failure::decode(detail.value.as_slice()).ok();
    }

    // Older Tonic servers put the Failure itself in the binary trailer.
    // Validate its message so a plain google.rpc.Status is not a Failure.
    let failure = Failure::decode(status.details()).ok()?;
    (failure.code().as_str_name() == status.message()
        && failure.field.as_deref() != Some(status.message()))
    .then_some(failure)
}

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
            json!({"code": error.code() as i32, "failure": failure(&error),
            "requestId": request_id(error.metadata()), "message": error.message()})
        }
    };
    println!("{reply}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tonic::{Code, Status};
    use wire::cloud::FailureCode;

    #[test]
    fn reads_standard_and_legacy_domain_details() {
        let expected = Failure {
            code: FailureCode::InvalidInput.into(),
            field: Some("replicas".into()),
        };
        let message = expected.code().as_str_name();
        let wrapped = RpcStatusDetails {
            details: vec![prost_types::Any {
                type_url: "type.googleapis.com/spitzli.cloud.v1.Failure".into(),
                value: expected.encode_to_vec(),
            }],
        };
        let status = Status::with_details(
            Code::InvalidArgument,
            message,
            wrapped.encode_to_vec().into(),
        );
        assert_eq!(failure(&status), Some(expected.clone()));

        let status = Status::with_details(
            Code::InvalidArgument,
            message,
            expected.encode_to_vec().into(),
        );
        assert_eq!(failure(&status), Some(expected.clone()));

        let status = Status::with_details(
            Code::InvalidArgument,
            "an unrelated gRPC error",
            expected.encode_to_vec().into(),
        );
        assert!(failure(&status).is_none());
    }
}
