//! Typed provider authoring and transport for the first container capability.

use std::{future::Future, pin::Pin, time::Duration};

use futures_util::StreamExt;
use tonic::{
    Request, Response, Status,
    transport::{Channel, Endpoint},
};
use wire::hosting::{
    Allocation, Capabilities, ConfigStatus, DomainRoute, DomainRouteObservation, HostingConfig,
    InspectRequest, Observation, ResourceRef, RuntimeLogRecord, RuntimeLogRequest,
    container_client::ContainerClient, container_server::Container,
    domain_routes_client::DomainRoutesClient, domain_routes_server::DomainRoutes,
    workload_logs_client::WorkloadLogsClient, workload_logs_server::WorkloadLogs,
};

pub mod identity;
#[cfg(feature = "plugin-jobs")]
pub mod jobs;
pub mod queue;
pub mod registry;
pub mod services;

/// Release of the hosting client adapter. Remote capabilities are negotiated separately.
pub const HOSTING_MANIFEST: &str = include_str!("../hosting.yml");

pub const CONTRACT: &str = "spitzli.provider.hosting.v1.Container";
pub const PROJECT_SCOPED_CONTRACT: &str = "spitzli.provider.hosting.v1.Container/project-scoped";
pub const MAX_REPLICAS: u32 = 10;
pub const CALL_TIMEOUT: Duration = Duration::from_secs(6);
pub const LOG_FOLLOW_TIMEOUT: Duration = Duration::from_secs(300);
pub const LOG_TAIL_LIMIT: u32 = 100;
pub const LOG_MESSAGE_LIMIT: usize = 2048;

pub type LogStream =
    Pin<Box<dyn futures_util::Stream<Item = Result<RuntimeLogRecord, Error>> + Send>>;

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
    fn validate(&self, config: HostingConfig) -> Call<'_, ConfigStatus>;
    fn ensure(&self, input: Allocation) -> Call<'_, Observation>;
    fn observe(&self, input: ResourceRef) -> Call<'_, Observation>;
    fn delete(&self, input: Allocation) -> Call<'_, Observation>;
    fn logs(&self, _input: RuntimeLogRequest) -> Call<'_, LogStream> {
        Box::pin(async { Err(Error::Unavailable) })
    }
    fn domain_route(&self, _input: DomainRoute) -> Call<'_, DomainRouteObservation> {
        Box::pin(async { Err(Error::Unavailable) })
    }
}

pub struct Remote {
    client: ContainerClient<Channel>,
    logs: WorkloadLogsClient<Channel>,
    routes: DomainRoutesClient<Channel>,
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
        let channel = endpoint.connect_lazy();
        let mut token: tonic::metadata::MetadataValue<_> = format!("Bearer {token}").parse()?;
        token.set_sensitive(true);
        Ok(Self {
            client: ContainerClient::new(channel.clone()).max_decoding_message_size(16_384),
            logs: WorkloadLogsClient::new(channel.clone()).max_decoding_message_size(4096),
            routes: DomainRoutesClient::new(channel).max_decoding_message_size(4096),
            token,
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

    remote!(validate, validate_config, HostingConfig, ConfigStatus);
    remote!(ensure, ensure, Allocation, Observation);
    remote!(observe, observe, ResourceRef, Observation);
    remote!(delete, delete, Allocation, Observation);

    fn domain_route(&self, input: DomainRoute) -> Call<'_, DomainRouteObservation> {
        Box::pin(async move {
            self.routes
                .clone()
                .reconcile_domain_route(self.request(input))
                .await
                .map(Response::into_inner)
                .map_err(|status| match status.code() {
                    tonic::Code::InvalidArgument => Error::Invalid,
                    _ => Error::Unavailable,
                })
        })
    }

    fn logs(&self, input: RuntimeLogRequest) -> Call<'_, LogStream> {
        Box::pin(async move {
            let follow = input.follow;
            let mut request = self.request(input);
            if follow {
                request.set_timeout(LOG_FOLLOW_TIMEOUT);
            }
            let stream = self
                .logs
                .clone()
                .read_runtime_logs(request)
                .await
                .map_err(|_| Error::Unavailable)?
                .into_inner();
            Ok(Box::pin(stream.map(|record| record.map_err(|_| Error::Unavailable))) as LogStream)
        })
    }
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
        request: Request<HostingConfig>,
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

#[tonic::async_trait]
impl<P: Provider> WorkloadLogs for Grpc<P> {
    type ReadRuntimeLogsStream =
        Pin<Box<dyn futures_util::Stream<Item = Result<RuntimeLogRecord, Status>> + Send>>;

    async fn read_runtime_logs(
        &self,
        request: Request<RuntimeLogRequest>,
    ) -> Result<Response<Self::ReadRuntimeLogsStream>, Status> {
        let input = self.authenticated(request).map_err(|status| *status)?;
        let stream = self.provider.logs(input).await.map_err(status)?;
        Ok(Response::new(Box::pin(
            stream.map(|item| item.map_err(status)),
        )))
    }
}

#[tonic::async_trait]
impl<P: Provider> DomainRoutes for Grpc<P> {
    async fn reconcile_domain_route(
        &self,
        request: Request<DomainRoute>,
    ) -> Result<Response<DomainRouteObservation>, Status> {
        let input = self.authenticated(request).map_err(|status| *status)?;
        self.provider
            .domain_route(input)
            .await
            .map(Response::new)
            .map_err(status)
    }
}

pub fn validate_http(port: u32, readiness_path: &str) -> bool {
    (1..=65_535).contains(&port)
        && readiness_path.len() <= 128
        && readiness_path.starts_with('/')
        && !readiness_path.contains("//")
        && readiness_path.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'.' | b'_' | b'~' | b'-')
        })
}

pub fn validate_commit(value: &str) -> bool {
    matches!(value.len(), 40 | 64)
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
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
