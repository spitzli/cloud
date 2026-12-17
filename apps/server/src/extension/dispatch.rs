use std::{
    collections::BTreeSet,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};

use crate::{
    domain::{Error, Project, Result},
    identity::{Actor, Identity},
    storage::{ExtensionBinding, ProviderBinding, extensions::ExtensionStore},
};
use anyhow::{Context, ensure};
use axum::{
    Json, Router,
    extract::{OriginalUri, Path, State},
    http::{HeaderMap, HeaderValue, StatusCode, header, uri::PathAndQuery},
    response::{IntoResponse, Response},
    routing::get,
};
use prost::Message;
use prost_reflect::{DynamicMessage, Kind, MessageDescriptor};
use rmcp::model::Tool;
use serde_json::Value;
use tonic::{
    Request, Status,
    client::Grpc,
    codec::{Codec, DecodeBuf, Decoder, EncodeBuf, Encoder},
    metadata::{Ascii, MetadataValue},
    transport::{Channel, Endpoint},
};
use tracing::{Instrument, field::Empty};
use wire::cloud::{FailureCode, ProjectId};

use super::{ExtensionContract, ExtensionFiles, ExtensionProviderFiles, read_bounded, validate};

mod rpc;

const MAX_MESSAGE_BYTES: usize = 16_384;
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(3);

pub struct ConfiguredExtension {
    contract: ExtensionContract,
    providers: Vec<ConfiguredProvider>,
    database_jobs: bool,
}

struct ConfiguredProvider {
    instance: String,
    endpoint: String,
    token_file: PathBuf,
}

impl ConfiguredProvider {
    fn load(files: ExtensionProviderFiles) -> anyhow::Result<Self> {
        ensure!(
            (1..=64).contains(&files.instance.len())
                && files.instance.as_bytes()[0].is_ascii_alphanumeric()
                && files.instance.bytes().all(|byte| byte.is_ascii_lowercase()
                    || byte.is_ascii_digit()
                    || matches!(byte, b'-' | b'_')),
            "invalid extension provider instance"
        );
        let endpoint = url::Url::parse(&files.endpoint)
            .map_err(|_| anyhow::anyhow!("invalid extension provider endpoint"))?;
        let loopback = match endpoint.host() {
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            _ => false,
        };
        ensure!(
            loopback
                && endpoint.scheme() == "http"
                && endpoint.port().is_some()
                && endpoint.path() == "/"
                && endpoint.username().is_empty()
                && endpoint.password().is_none()
                && endpoint.query().is_none()
                && endpoint.fragment().is_none(),
            "extension provider must use a loopback HTTP origin with an explicit port"
        );
        Ok(Self {
            instance: files.instance,
            endpoint: endpoint.origin().ascii_serialization(),
            token_file: files.token_file,
        })
    }

    fn binding(&self) -> ProviderBinding<'_> {
        ProviderBinding {
            instance: &self.instance,
            endpoint: &self.endpoint,
        }
    }

    fn connect(&self) -> anyhow::Result<RemoteProvider> {
        let token =
            read_bounded(&self.token_file, 514).context("read extension provider token file")?;
        let token = std::str::from_utf8(&token)
            .context("invalid extension provider token")?
            .trim_end_matches(['\r', '\n']);
        ensure!(
            (32..=512).contains(&token.len()) && token.bytes().all(|byte| byte.is_ascii_graphic()),
            "invalid extension provider token"
        );
        let mut credential: MetadataValue<Ascii> = format!("Bearer {token}")
            .parse()
            .context("invalid extension provider token")?;
        credential.set_sensitive(true);
        let channel = Endpoint::from_shared(self.endpoint.clone())?
            .connect_timeout(PROVIDER_TIMEOUT)
            .timeout(PROVIDER_TIMEOUT)
            .connect_lazy();
        Ok(RemoteProvider {
            channel,
            credential,
        })
    }
}

impl ConfiguredExtension {
    pub fn load_all(files: Vec<ExtensionFiles>) -> anyhow::Result<Vec<Self>> {
        let mut extensions = files
            .into_iter()
            .map(Self::load)
            .collect::<anyhow::Result<Vec<_>>>()?;
        ExtensionContract::validate_catalog(
            extensions.iter().map(|extension| &extension.contract),
        )?;
        extensions.sort_by(|first, second| first.namespace().cmp(second.namespace()));
        Ok(extensions)
    }

    pub fn namespace(&self) -> &str {
        self.contract.namespace()
    }

    pub fn database_jobs(&self) -> bool {
        self.database_jobs
    }

    pub fn load(files: ExtensionFiles) -> anyhow::Result<Self> {
        let providers = match (
            files.provider_endpoint,
            files.provider_token_file,
            files.providers,
        ) {
            (Some(endpoint), Some(token_file), providers) if providers.is_empty() => {
                vec![ExtensionProviderFiles {
                    instance: "default".into(),
                    endpoint,
                    token_file,
                }]
            }
            (None, None, providers) if !providers.is_empty() => providers,
            _ => anyhow::bail!("configure extension providers or one endpoint and token file"),
        };
        let providers = providers
            .into_iter()
            .map(ConfiguredProvider::load)
            .collect::<anyhow::Result<Vec<_>>>()?;
        let mut instances = BTreeSet::new();
        let mut endpoints = BTreeSet::new();
        ensure!(
            providers
                .iter()
                .all(|provider| instances.insert(&provider.instance)
                    && endpoints.insert(&provider.endpoint)),
            "extension provider instances and endpoints must be unique"
        );
        let contract = validate(&files.manifest, &files.descriptors)?;
        ensure!(
            contract.method.input().fields().len() == 1,
            "the extension read supports only the project input field"
        );
        Ok(Self {
            contract,
            providers,
            database_jobs: files.database_jobs,
        })
    }

    pub fn binding(&self) -> ExtensionBinding<'_> {
        ExtensionBinding {
            action: self.contract.permission(),
            manifest_sha256: self.contract.manifest_sha256(),
        }
    }

    pub fn provider(&self, instance: Option<&str>) -> anyhow::Result<ProviderBinding<'_>> {
        let provider = match instance {
            Some(instance) => self
                .providers
                .iter()
                .find(|provider| provider.instance == instance),
            None => self.providers.first(),
        };
        Ok(provider
            .context("extension provider is not configured")?
            .binding())
    }

    pub fn check_upgrade(&self, previous: &ExtensionContract) -> anyhow::Result<()> {
        self.contract.compatible_successor_of(previous)
    }

    pub fn connect(self, store: Arc<dyn ExtensionStore>) -> anyhow::Result<Arc<Dispatcher>> {
        let providers = self
            .providers
            .iter()
            .map(ConfiguredProvider::connect)
            .collect::<anyhow::Result<_>>()?;
        let rpc = PathAndQuery::try_from(self.contract.declaration.rpc.as_str())?;
        let tool = self.contract.tool()?;
        Ok(Arc::new(Dispatcher {
            extension: self,
            store,
            providers,
            rpc,
            tool,
        }))
    }
}

#[derive(Clone)]
struct Ingress {
    identity: Identity,
    dispatcher: Arc<Dispatcher>,
}

fn pinned_release(headers: &HeaderMap) -> Result<Option<&str>> {
    let mut values = headers.get_all(header::IF_MATCH).iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    let digest = value
        .to_str()
        .ok()
        .and_then(|value| value.strip_prefix('"'))
        .and_then(|value| value.strip_suffix('"'))
        .filter(|value| {
            value.len() == 64
                && value
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
        .ok_or_else(|| Error::invalid("if-match"))?;
    if values.next().is_some() {
        return Err(Error::invalid("if-match"));
    }
    Ok(Some(digest))
}

async fn rest(
    State(rest): State<Ingress>,
    Path(project): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> crate::transport::http::HttpResult<Response> {
    let actor = rest.identity.header(&headers, false).await;
    if rest.dispatcher.conceals_from(actor.as_ref().ok()).await {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }
    let invocation = Invocation::new()?;
    let result = async {
        let actor = actor?;
        if uri.query().is_some() {
            return Err(Error::invalid("query"));
        }
        let project = Project::parse(Some(ProjectId { value: project }))?;
        rest.dispatcher
            .invoke(
                &actor,
                project,
                &invocation.request_id,
                pinned_release(&headers)?,
            )
            .await
    }
    .instrument(invocation.span.clone())
    .await;
    invocation.log(
        &rest.dispatcher,
        "rest",
        result
            .as_ref()
            .map_or_else(|error| error.code.as_str_name(), |_| "ok"),
    );
    let mut response = match result {
        Ok(output) => Json(output).into_response(),
        Err(error) if error.code == FailureCode::InvalidInput && error.field == Some("release") => {
            StatusCode::PRECONDITION_FAILED.into_response()
        }
        Err(error) => crate::transport::http::HttpError(error).into_response(),
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    invocation.attach(response.headers_mut());
    Ok(response)
}

#[derive(Clone)]
struct ProjectTools {
    identity: Identity,
    extensions: Arc<[Arc<Dispatcher>]>,
}

/// Mounted with or without an installed extension, so its presence reveals nothing.
pub fn project_tools_router(extensions: Arc<[Arc<Dispatcher>]>, identity: Identity) -> Router {
    Router::new()
        .route("/v1/projects/{project_id}/extensions", get(project_tools))
        .with_state(ProjectTools {
            identity,
            extensions,
        })
}

async fn project_tools(
    State(tools): State<ProjectTools>,
    Path(project): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> crate::transport::http::HttpResult<Response> {
    let actor = tools.identity.header(&headers, false).await?;
    if uri.query().is_some() {
        return Err(Error::invalid("query").into());
    }
    let project = Project::parse(Some(ProjectId { value: project }))?;
    let mut items = Vec::new();
    for extension in tools.extensions.iter() {
        if let Some(item) = extension.project_tool(&actor, project).await? {
            items.push(item);
        }
    }
    let mut response = Json(serde_json::json!({ "items": items })).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

pub struct Dispatcher {
    extension: ConfiguredExtension,
    store: Arc<dyn ExtensionStore>,
    providers: Vec<RemoteProvider>,
    rpc: PathAndQuery,
    tool: Tool,
}

struct RemoteProvider {
    channel: Channel,
    credential: MetadataValue<Ascii>,
}

impl Dispatcher {
    fn provider_bindings(&self) -> Vec<ProviderBinding<'_>> {
        self.extension
            .providers
            .iter()
            .map(ConfiguredProvider::binding)
            .collect()
    }

    pub(crate) fn socket_operation(&self) -> &str {
        &self.extension.contract.declaration.websocket
    }

    pub(crate) fn tool(&self) -> &Tool {
        &self.tool
    }

    pub(crate) fn action(&self) -> &str {
        self.extension.contract.permission()
    }

    pub(crate) fn is_private(&self) -> bool {
        self.extension.contract.declaration.private
    }

    pub(crate) async fn conceals_from(&self, actor: Option<&Actor>) -> bool {
        if !self.is_private() {
            return false;
        }
        match actor {
            Some(actor) => !matches!(
                self.store
                    .discover_extension(actor, self.extension.binding(), None)
                    .await,
                Ok(true)
            ),
            None => true,
        }
    }

    pub(crate) async fn discover(&self, actor: &Actor) -> Result<bool> {
        self.store
            .discover_extension(
                actor,
                self.extension.binding(),
                Some(&self.provider_bindings()),
            )
            .await
    }

    pub(crate) async fn invoke_json(
        &self,
        actor: &Actor,
        transport: &'static str,
        input: Value,
        supplied_key: bool,
    ) -> Result<(String, Result<Value>)> {
        let invocation = Invocation::new()?;
        let result = async {
            if supplied_key {
                return Err(Error::invalid("idempotencyKey"));
            }
            let input = DynamicMessage::deserialize(self.extension.contract.method.input(), input)
                .map_err(|_| Error::invalid("input"))?;
            let project = project_from_message(input)?;
            let output = self
                .invoke(actor, project, &invocation.request_id, None)
                .await?;
            serde_json::to_value(output).map_err(|_| FailureCode::Unavailable.into())
        }
        .instrument(invocation.span.clone())
        .await;
        invocation.log(
            self,
            transport,
            result
                .as_ref()
                .map_or_else(|error| error.code.as_str_name(), |_| "ok"),
        );
        Ok((invocation.request_id, result))
    }

    /// Lists this extension as a project tool only when the same Core checks as an invocation pass.
    async fn project_tool(&self, actor: &Actor, project: Project) -> Result<Option<Value>> {
        let contract = &self.extension.contract;
        let Some(ui) = contract.project_tools_ui() else {
            return Ok(None);
        };
        let invocation = Invocation::new()?;
        let result = self
            .store
            .authorize_extension(
                actor,
                project,
                self.extension.binding(),
                &self.provider_bindings(),
                contract.has_configuration(),
            )
            .instrument(invocation.span.clone())
            .await;
        let listed = match result {
            Ok(_) => true,
            Err(error)
                if matches!(
                    error.code,
                    FailureCode::Forbidden
                        | FailureCode::NotFound
                        | FailureCode::OfferingUnavailable
                ) =>
            {
                false
            }
            Err(error) => {
                invocation.log(self, "discovery", error.code.as_str_name());
                return Err(error);
            }
        };
        invocation.log(self, "discovery", if listed { "ok" } else { "hidden" });
        if !listed {
            return Ok(None);
        }
        let mut tool = serde_json::json!({
            "namespace": contract.declaration.namespace,
            "title": ui.title,
            "path": contract.declaration.rest.replace("{project_id}", &project.wire().value),
        });
        if let Some(view) = &ui.view {
            tool["view"] = serde_json::json!(view);
            tool["release"] = serde_json::json!({
                "manifestSha256": contract.manifest_sha256(),
                "version": contract.declaration.version().map_err(|_| FailureCode::Unavailable)?.to_string(),
            });
        }
        Ok(Some(tool))
    }

    pub fn rest_router(self: Arc<Self>, identity: Identity) -> Router {
        Router::new()
            .route(&self.extension.contract.declaration.rest, get(rest))
            .with_state(Ingress {
                identity,
                dispatcher: self,
            })
    }

    async fn invoke(
        &self,
        actor: &Actor,
        project: Project,
        request_id: &str,
        release: Option<&str>,
    ) -> Result<DynamicMessage> {
        tracing::Span::current().record("project", tracing::field::display(project.wire().value));
        let providers = self.provider_bindings();
        let (index, configuration) = self
            .store
            .authorize_extension(
                actor,
                project,
                self.extension.binding(),
                &providers,
                self.extension.contract.has_configuration(),
            )
            .await?;
        if release.is_some_and(|digest| digest != self.extension.contract.manifest_sha256()) {
            return Err(Error::invalid("release"));
        }
        let provider = self.providers.get(index).ok_or(FailureCode::Unavailable)?;
        tracing::Span::current().record(
            "provider",
            self.extension.providers[index].instance.as_str(),
        );
        let method = &self.extension.contract.method;
        let mut input = DynamicMessage::new(method.input());
        let field = method
            .input()
            .get_field_by_name("project")
            .ok_or(FailureCode::Unavailable)?;
        let Kind::Message(project_type) = field.kind() else {
            return Err(FailureCode::Unavailable.into());
        };
        let project_message =
            DynamicMessage::decode(project_type, project.wire().encode_to_vec().as_slice())
                .map_err(|_| FailureCode::Unavailable)?;
        input.set_field(&field, prost_reflect::Value::Message(project_message));

        let mut request = Request::new(input);
        request.set_timeout(PROVIDER_TIMEOUT);
        request
            .metadata_mut()
            .insert("authorization", provider.credential.clone());
        request.metadata_mut().insert(
            "x-request-id",
            request_id.parse().map_err(|_| FailureCode::Unavailable)?,
        );
        if let Some(configuration) = &configuration {
            let bytes = self
                .extension
                .contract
                .configuration_message(&configuration.configuration)
                .map_err(|_| FailureCode::Unavailable)?
                .encode_to_vec();
            request.metadata_mut().insert_bin(
                "spitzli-extension-config-bin",
                MetadataValue::from_bytes(&bytes),
            );
        }
        let mut client = Grpc::new(provider.channel.clone())
            .max_decoding_message_size(MAX_MESSAGE_BYTES)
            .max_encoding_message_size(MAX_MESSAGE_BYTES);
        let response = tokio::time::timeout(PROVIDER_TIMEOUT, async {
            client.ready().await.map_err(|_| FailureCode::Unavailable)?;
            client
                .unary(
                    request,
                    self.rpc.clone(),
                    DynamicCodec {
                        descriptor: method.output(),
                        invalid_message: || Status::internal("invalid extension response"),
                    },
                )
                .await
                .map_err(|_| FailureCode::Unavailable)
        })
        .await
        .map_err(|_| FailureCode::Unavailable)??;
        let output = response.into_inner();
        if output.encoded_len() > MAX_MESSAGE_BYTES {
            return Err(FailureCode::Unavailable.into());
        }
        // A provider reply must still be authorized when its result leaves Core.
        if release.is_some() {
            let current = self
                .store
                .authorize_extension(
                    actor,
                    project,
                    self.extension.binding(),
                    &providers,
                    self.extension.contract.has_configuration(),
                )
                .await?;
            if current != (index, configuration) {
                return Err(Error::invalid("release"));
            }
        } else {
            // A provider drain may finish an admitted read, but cannot preserve a revoked grant.
            self.store
                .reauthorize_extension(actor, project, self.extension.binding())
                .await?;
        }
        Ok(output)
    }
}

fn project_from_message(input: DynamicMessage) -> Result<Project> {
    let Some(project) = input.get_field_by_name("project") else {
        return Err(Error::invalid("project"));
    };
    let prost_reflect::Value::Message(project) = project.as_ref() else {
        return Err(Error::invalid("project"));
    };
    if input.unknown_fields().next().is_some() || project.unknown_fields().next().is_some() {
        return Err(Error::invalid("input"));
    }
    let id = project
        .transcode_to::<ProjectId>()
        .map_err(|_| Error::invalid("project"))?;
    Project::parse(Some(id))
}

struct Invocation {
    request_id: String,
    started: Instant,
    span: tracing::Span,
}

impl Invocation {
    fn new() -> Result<Self> {
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| FailureCode::Unavailable)?;
        Ok(Self {
            request_id: format!("{:032x}", u128::from_be_bytes(random)),
            started: Instant::now(),
            span: tracing::info_span!(
                "extension",
                project = Empty,
                principal = Empty,
                provider = Empty
            ),
        })
    }

    fn log(&self, dispatcher: &Dispatcher, transport: &'static str, outcome: &str) {
        tracing::info!(parent: &self.span, request_id = self.request_id,
            action = dispatcher.extension.binding().action, transport, outcome,
            elapsed_ms = self.started.elapsed().as_millis() as u64, "extension invocation");
    }

    fn attach(&self, headers: &mut HeaderMap) {
        if let Ok(value) = HeaderValue::from_str(&self.request_id) {
            headers.insert("x-request-id", value);
        }
    }
}

struct DynamicCodec {
    descriptor: MessageDescriptor,
    invalid_message: fn() -> Status,
}
struct DynamicEncoder;
struct DynamicDecoder(MessageDescriptor, fn() -> Status);

impl Codec for DynamicCodec {
    type Encode = DynamicMessage;
    type Decode = DynamicMessage;
    type Encoder = DynamicEncoder;
    type Decoder = DynamicDecoder;

    fn encoder(&mut self) -> Self::Encoder {
        DynamicEncoder
    }
    fn decoder(&mut self) -> Self::Decoder {
        DynamicDecoder(self.descriptor.clone(), self.invalid_message)
    }
}

impl Encoder for DynamicEncoder {
    type Item = DynamicMessage;
    type Error = Status;
    fn encode(
        &mut self,
        message: DynamicMessage,
        dst: &mut EncodeBuf<'_>,
    ) -> std::result::Result<(), Status> {
        message
            .encode(dst)
            .map_err(|_| Status::internal("could not encode extension request"))
    }
}

impl Decoder for DynamicDecoder {
    type Item = DynamicMessage;
    type Error = Status;
    fn decode(
        &mut self,
        src: &mut DecodeBuf<'_>,
    ) -> std::result::Result<Option<DynamicMessage>, Status> {
        DynamicMessage::decode(self.0.clone(), src)
            .map(Some)
            .map_err(|_| (self.1)())
    }
}
