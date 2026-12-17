//! Public Spitzli Cloud messages, typed gRPC clients and client transport helpers.

#[allow(clippy::useless_borrows_in_formatting)]
pub mod v1 {
    tonic::include_proto!("spitzli.cloud.v1");
    include!(concat!(env!("OUT_DIR"), "/spitzli.cloud.v1.serde.rs"));
}

#[allow(clippy::useless_borrows_in_formatting)]
pub mod iam {
    tonic::include_proto!("spitzli.iam.v1");
    include!(concat!(env!("OUT_DIR"), "/spitzli.iam.v1.serde.rs"));
}

use prost::Message as _;
use std::{net::IpAddr, time::Duration};
use tonic::{
    Request, Status,
    metadata::AsciiMetadataValue,
    transport::{Certificate, Channel, ClientTlsConfig, Endpoint},
};
use url::Url;

pub const DESCRIPTOR: &[u8] = tonic::include_file_descriptor_set!("cloud");
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, thiserror::Error)]
pub enum ConnectError {
    #[error("use an HTTPS origin or an HTTP loopback IP origin")]
    Origin,
    #[error("invalid bearer credential")]
    Credential,
    #[error("gRPC transport could not connect")]
    Transport(#[from] tonic::transport::Error),
}

pub fn origin(value: &str) -> Result<Url, ConnectError> {
    let uri = Url::parse(value).map_err(|_| ConnectError::Origin)?;
    if uri.host().is_none()
        || !uri.username().is_empty()
        || uri.password().is_some()
        || uri.path() != "/"
        || uri.query().is_some()
        || uri.fragment().is_some()
    {
        return Err(ConnectError::Origin);
    }
    let ip = match uri.host() {
        Some(url::Host::Ipv4(ip)) => Some(IpAddr::V4(ip)),
        Some(url::Host::Ipv6(ip)) => Some(IpAddr::V6(ip)),
        _ => None,
    };
    match uri.scheme() {
        "https" => Ok(uri),
        "http" if ip.is_some_and(|ip| ip.is_loopback()) => Ok(uri),
        _ => Err(ConnectError::Origin),
    }
}

pub struct Client {
    channel: Channel,
    bearer: AsciiMetadataValue,
}

impl Client {
    pub fn bearer(token: &str) -> Result<AsciiMetadataValue, ConnectError> {
        if token.is_empty()
            || token.len() > 16_384
            || !token.bytes().all(|byte| matches!(byte, 0x21..=0x7e))
        {
            return Err(ConnectError::Credential);
        }
        let mut bearer: AsciiMetadataValue = format!("Bearer {token}")
            .parse()
            .map_err(|_| ConnectError::Credential)?;
        bearer.set_sensitive(true);
        Ok(bearer)
    }

    pub async fn connect(
        endpoint: &str,
        token: &str,
        ca_pem: Option<&[u8]>,
    ) -> Result<Self, ConnectError> {
        let uri = origin(endpoint)?;
        let bearer = Self::bearer(token)?;
        let mut endpoint = Endpoint::from_shared(uri.to_string())?.connect_timeout(CONNECT_TIMEOUT);
        if uri.scheme() == "https" {
            let tls = ClientTlsConfig::new().with_native_roots();
            let tls = if let Some(pem) = ca_pem {
                tls.ca_certificate(Certificate::from_pem(pem))
            } else {
                tls
            };
            endpoint = endpoint.tls_config(tls)?;
        } else if ca_pem.is_some() {
            return Err(ConnectError::Origin);
        }
        Ok(Self {
            channel: endpoint.connect().await?,
            bearer,
        })
    }

    /// The connected Core channel for generated extension clients.
    pub fn channel(&self) -> Channel {
        self.channel.clone()
    }

    pub fn iam(&self) -> iam::iam_client::IamClient<Channel> {
        iam::iam_client::IamClient::new(self.channel.clone())
    }

    pub fn apps(&self) -> v1::apps_client::AppsClient<Channel> {
        v1::apps_client::AppsClient::new(self.channel.clone())
            .max_decoding_message_size(1024 * 1024)
    }

    pub fn operations(&self) -> v1::operations_client::OperationsClient<Channel> {
        v1::operations_client::OperationsClient::new(self.channel.clone())
            .max_decoding_message_size(1024 * 1024)
    }

    #[allow(clippy::result_large_err)]
    pub fn request<T>(
        &self,
        input: T,
        timeout: Duration,
        key: Option<&str>,
    ) -> Result<Request<T>, Status> {
        let mut req = Request::new(input);
        req.set_timeout(timeout);
        req.metadata_mut()
            .insert("authorization", self.bearer.clone());
        if let Some(key) = key {
            req.metadata_mut().insert(
                "idempotency-key",
                key.parse()
                    .map_err(|_| Status::invalid_argument("invalid idempotency key"))?,
            );
        }
        Ok(req)
    }
}

/// Decode the first typed Cloud failure attached to a gRPC status.
pub fn failure(status: &Status) -> Option<v1::Failure> {
    // tonic exposes the encoded google.rpc.Status in status.details().
    let envelope = RpcStatus::decode(status.details()).ok()?;
    envelope.details.iter().find_map(|detail| {
        if detail.type_url.rsplit('/').next() == Some("spitzli.cloud.v1.Failure") {
            v1::Failure::decode(detail.value.as_slice()).ok()
        } else {
            None
        }
    })
}

#[derive(prost::Message)]
struct RpcStatus {
    #[prost(message, repeated, tag = "3")]
    details: Vec<Detail>,
}

#[derive(prost::Message)]
struct Detail {
    #[prost(string, tag = "1")]
    type_url: String,
    #[prost(bytes, tag = "2")]
    value: Vec<u8>,
}
