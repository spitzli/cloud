//! Typed provider authoring and transport for the first container capability.

use std::{future::Future, pin::Pin, time::Duration};

use tonic::{
    Request, Response, Status,
    transport::{Channel, Endpoint},
};
use wire::private::{
    Allocation, Capabilities, ConfigStatus, FixtureConfig, InspectRequest, Observation,
    ResourceRef, container_client::ContainerClient, container_server::Container,
};

#[cfg(feature = "fixture")]
pub mod fixture;

pub const CONTRACT: &str = "spitzli.provider.v1.Container";
pub const MAX_REPLICAS: u32 = 10;
pub const CALL_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    #[error("invalid provider input")]
    Invalid,
    #[error("provider is unavailable")]
    Unavailable,
}

pub type Call<'a, T> = Pin<Box<dyn Future<Output = Result<T, Error>> + Send + 'a>>;

pub trait Provider: Send + Sync + 'static {
    fn inspect(&self) -> Call<'_, Capabilities>;
    fn validate(&self, config: FixtureConfig) -> Call<'_, ConfigStatus>;
    fn ensure(&self, input: Allocation) -> Call<'_, Observation>;
    fn observe(&self, input: ResourceRef) -> Call<'_, Observation>;
    fn delete(&self, input: Allocation) -> Call<'_, Observation>;
}

pub struct Remote {
    client: ContainerClient<Channel>,
    token: tonic::metadata::MetadataValue<tonic::metadata::Ascii>,
}

impl Remote {
    pub fn new(uri: String, token: &str) -> anyhow::Result<Self> {
        let mut endpoint = Endpoint::from_shared(uri)?
            .timeout(CALL_TIMEOUT)
            .connect_timeout(Duration::from_secs(2));
        match (endpoint.uri().scheme_str(), endpoint.uri().host()) {
            (Some("https"), _) => {
                endpoint = endpoint
                    .tls_config(tonic::transport::ClientTlsConfig::new().with_native_roots())?;
            }
            (Some("http"), Some("127.0.0.1" | "[::1]")) => {}
            _ => anyhow::bail!("provider endpoint requires TLS or a loopback IP"),
        }
        anyhow::ensure!(
            token.len() >= 32,
            "provider token needs at least 32 characters"
        );
        Ok(Self {
            client: ContainerClient::new(endpoint.connect_lazy()).max_decoding_message_size(16_384),
            token: format!("Bearer {token}").parse()?,
        })
    }

    fn request<T>(&self, input: T) -> Request<T> {
        let mut request = Request::new(input);
        request.set_timeout(CALL_TIMEOUT);
        request
            .metadata_mut()
            .insert("authorization", self.token.clone());
        request
    }
}

macro_rules! remote {
    ($method:ident, $rpc:ident, $input:ty, $output:ty) => {
        fn $method(&self, input: $input) -> Call<'_, $output> {
            Box::pin(async move {
                self.client
                    .clone()
                    .$rpc(self.request(input))
                    .await
                    .map(Response::into_inner)
                    .map_err(|status| match status.code() {
                        tonic::Code::InvalidArgument => Error::Invalid,
                        _ => Error::Unavailable,
                    })
            })
        }
    };
}

impl Provider for Remote {
    fn inspect(&self) -> Call<'_, Capabilities> {
        Box::pin(async move {
            self.client
                .clone()
                .inspect_capabilities(self.request(InspectRequest {}))
                .await
                .map(Response::into_inner)
                .map_err(|_| Error::Unavailable)
        })
    }

    remote!(validate, validate_config, FixtureConfig, ConfigStatus);
    remote!(ensure, ensure, Allocation, Observation);
    remote!(observe, observe, ResourceRef, Observation);
    remote!(delete, delete, Allocation, Observation);
}

pub struct Grpc<P> {
    provider: P,
    authorization: String,
}

impl<P> Grpc<P> {
    pub fn new(provider: P, token: &str) -> anyhow::Result<Self> {
        anyhow::ensure!(
            token.len() >= 32,
            "provider token needs at least 32 characters"
        );
        Ok(Self {
            provider,
            authorization: format!("Bearer {token}"),
        })
    }

    fn authenticated<T>(&self, request: Request<T>) -> Result<T, Box<Status>> {
        use subtle::ConstantTimeEq;
        let provided = request
            .metadata()
            .get("authorization")
            .map(|value| value.as_bytes());
        if provided.is_some_and(|value| bool::from(self.authorization.as_bytes().ct_eq(value))) {
            return Ok(request.into_inner());
        }
        Err(Box::new(Status::unauthenticated(
            "invalid provider credential",
        )))
    }
}

fn status(error: Error) -> Status {
    match error {
        Error::Invalid => Status::invalid_argument(error.to_string()),
        Error::Unavailable => Status::unavailable(error.to_string()),
    }
}

#[tonic::async_trait]
impl<P: Provider> Container for Grpc<P> {
    async fn inspect_capabilities(
        &self,
        request: Request<InspectRequest>,
    ) -> Result<Response<Capabilities>, Status> {
        self.authenticated(request).map_err(|status| *status)?;
        self.provider
            .inspect()
            .await
            .map(Response::new)
            .map_err(status)
    }

    async fn validate_config(
        &self,
        request: Request<FixtureConfig>,
    ) -> Result<Response<ConfigStatus>, Status> {
        let input = self.authenticated(request).map_err(|status| *status)?;
        self.provider
            .validate(input)
            .await
            .map(Response::new)
            .map_err(status)
    }

    async fn ensure(&self, request: Request<Allocation>) -> Result<Response<Observation>, Status> {
        let input = self.authenticated(request).map_err(|status| *status)?;
        self.provider
            .ensure(input)
            .await
            .map(Response::new)
            .map_err(status)
    }

    async fn observe(
        &self,
        request: Request<ResourceRef>,
    ) -> Result<Response<Observation>, Status> {
        let input = self.authenticated(request).map_err(|status| *status)?;
        self.provider
            .observe(input)
            .await
            .map(Response::new)
            .map_err(status)
    }

    async fn delete(&self, request: Request<Allocation>) -> Result<Response<Observation>, Status> {
        let input = self.authenticated(request).map_err(|status| *status)?;
        self.provider
            .delete(input)
            .await
            .map(Response::new)
            .map_err(status)
    }
}

pub fn validate_image(image: &str) -> bool {
    let Some((name, digest)) = image.split_once("@sha256:") else {
        return false;
    };
    (1..=255).contains(&name.len())
        && name
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && name
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric)
        && name.bytes().all(
            |byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-' | b':' | b'/'),
        )
        && digest.len() == 64
        && digest
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'f' | b'0'..=b'9'))
}
