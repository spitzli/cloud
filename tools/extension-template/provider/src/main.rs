use std::net::SocketAddr;

use contract::{
    Configuration, ReadRequest, ReadResponse,
    plugin_server::{Plugin, PluginServer},
};
use prost::Message as _;
use subtle::ConstantTimeEq as _;
use tonic::{Request, Response, Status, metadata::MetadataMap};

mod cloud {
    /// `spitzli.cloud.v1.ProjectId` from the vendored Core contract.
    #[derive(Clone, PartialEq, Eq, Hash, prost::Message)]
    pub struct ProjectId {
        #[prost(string, tag = "1")]
        pub value: String,
    }
}

mod contract {
    include!(concat!(env!("OUT_DIR"), "/contract.rs"));
}

/// Core sends the typed, non-secret settings of this provider instance in this header.
const CONFIGURATION: &str = "spitzli-extension-config-bin";

struct Provider {
    authorization: String,
}

#[tonic::async_trait]
impl Plugin for Provider {
    async fn read(&self, request: Request<ReadRequest>) -> Result<Response<ReadResponse>, Status> {
        let metadata = request.metadata();
        let authenticated = metadata
            .get("authorization")
            .is_some_and(|value| bool::from(self.authorization.as_bytes().ct_eq(value.as_bytes())));
        if !authenticated {
            tracing::warn!(outcome = "unauthenticated", "plugin read rejected");
            return Err(Status::unauthenticated("invalid provider credential"));
        }
        let request_id = request_id(metadata)?;
        let settings = configuration(metadata)?;
        let project = request
            .into_inner()
            .project
            .map(|project| project.value)
            .filter(|value| valid_id(value))
            .ok_or_else(|| Status::invalid_argument("invalid project ID"))?;
        tracing::info!(request_id, project, outcome = "ok", "plugin read");
        Ok(Response::new(ReadResponse {
            notice: if settings.message.is_empty() {
                "No notice configured".into()
            } else {
                settings.message
            },
            severity: settings.severity,
            project: if settings.show_project {
                project
            } else {
                String::new()
            },
        }))
    }
}

/// Core correlates its audit log with provider logs through this ID.
fn request_id(metadata: &MetadataMap) -> Result<String, Status> {
    metadata
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .filter(|value| {
            value.len() == 32
                && value
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
        .map(str::to_owned)
        .ok_or_else(|| Status::invalid_argument("invalid request ID"))
}

fn configuration(metadata: &MetadataMap) -> Result<Configuration, Status> {
    let Some(encoded) = metadata.get_bin(CONFIGURATION) else {
        return Ok(Configuration::default());
    };
    let bytes = encoded
        .to_bytes()
        .map_err(|_| Status::invalid_argument("invalid configuration encoding"))?;
    Configuration::decode(bytes).map_err(|_| Status::invalid_argument("invalid configuration"))
}

fn valid_id(value: &str) -> bool {
    value
        .parse::<i64>()
        .is_ok_and(|id| id > 0 && id.to_string() == value)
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
        "bind the provider to a loopback IP"
    );
    let token = std::env::var("PROVIDER_TOKEN")?;
    anyhow::ensure!(
        (32..=512).contains(&token.len()) && token.bytes().all(|byte| byte.is_ascii_graphic()),
        "PROVIDER_TOKEN must contain 32–512 printable ASCII characters"
    );
    let provider = Provider {
        authorization: format!("Bearer {token}"),
    };
    tracing::info!(%address, "plugin provider listening");
    tonic::transport::Server::builder()
        .add_service(PluginServer::new(provider).max_decoding_message_size(16_384))
        .serve(address)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use contract::Severity;
    use tonic::{Code, metadata::MetadataValue};

    const TOKEN: &str = "test-token-0123456789abcdef0123456789";
    const REQUEST: &str = "0123456789abcdef0123456789abcdef";

    fn provider() -> Provider {
        Provider {
            authorization: format!("Bearer {TOKEN}"),
        }
    }

    fn request(project: &str, settings: Option<Configuration>) -> Request<ReadRequest> {
        let mut request = Request::new(ReadRequest {
            project: Some(cloud::ProjectId {
                value: project.into(),
            }),
        });
        let metadata = request.metadata_mut();
        metadata.insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
        metadata.insert("x-request-id", REQUEST.parse().unwrap());
        if let Some(settings) = settings {
            metadata.insert_bin(
                CONFIGURATION,
                MetadataValue::from_bytes(&settings.encode_to_vec()),
            );
        }
        request
    }

    #[tokio::test]
    async fn rejects_callers_without_the_provider_credential() {
        let mut call = request("42", None);
        call.metadata_mut().remove("authorization");
        let error = provider().read(call).await.unwrap_err();
        assert_eq!(error.code(), Code::Unauthenticated);
    }

    #[tokio::test]
    async fn rejects_invalid_projects_and_request_ids() {
        for project in ["", "0", "042", "-1", "9223372036854775808"] {
            let error = provider().read(request(project, None)).await.unwrap_err();
            assert_eq!(error.code(), Code::InvalidArgument, "{project}");
        }
        let mut call = request("42", None);
        call.metadata_mut()
            .insert("x-request-id", "not-a-request-id".parse().unwrap());
        assert_eq!(
            provider().read(call).await.unwrap_err().code(),
            Code::InvalidArgument
        );
    }

    #[tokio::test]
    async fn answers_with_defaults_and_typed_configuration() {
        let plain = provider().read(request("42", None)).await.unwrap();
        assert_eq!(plain.get_ref().notice, "No notice configured");
        assert!(plain.get_ref().project.is_empty());

        let settings = Configuration {
            message: "Maintenance on Friday".into(),
            severity: Severity::Warning as i32,
            show_project: true,
        };
        let configured = provider()
            .read(request("42", Some(settings)))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(configured.notice, "Maintenance on Friday");
        assert_eq!(configured.severity(), Severity::Warning);
        assert_eq!(configured.project, "42");
    }
}
