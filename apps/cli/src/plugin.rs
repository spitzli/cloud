use std::{
    fs::File,
    io::Read as _,
    path::{Path, PathBuf},
};

use anyhow::{Context as _, ensure};
use prost::Message as _;
use prost_reflect::{DescriptorPool, DynamicMessage, MessageDescriptor};
use serde::Deserialize;
use sha2::{Digest as _, Sha256};
use tonic::{
    Status,
    codec::{Codec, DecodeBuf, Decoder, EncodeBuf, Encoder},
    codegen::http::uri::PathAndQuery,
};

use super::{Context, resource_id};

const MESSAGE_LIMIT: usize = 16_384;
const DESCRIPTOR_LIMIT: usize = 256 * 1024;

#[derive(clap::Args)]
pub struct Invocation {
    namespace: String,
    command: String,
    #[arg(long)]
    manifest: PathBuf,
    #[arg(long)]
    descriptor: PathBuf,
    #[arg(long, value_parser = resource_id)]
    project: String,
}

#[derive(Deserialize)]
struct Manifest {
    namespace: String,
    rpc: String,
    descriptor_sha256: String,
    cli: Contribution,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Contribution {
    command: String,
}

fn read(path: &Path, limit: usize) -> anyhow::Result<Vec<u8>> {
    let file = File::open(path)?;
    ensure!(
        file.metadata()?.is_file(),
        "expected a regular plugin release artifact"
    );
    let mut buffer = Vec::new();
    file.take((limit + 1) as u64).read_to_end(&mut buffer)?;
    ensure!(
        buffer.len() <= limit,
        "plugin release artifact exceeds size limit"
    );
    Ok(buffer)
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

impl Invocation {
    pub(super) async fn run(self, ctx: &Context) -> anyhow::Result<()> {
        let manifest_bytes = read(&self.manifest, 64 * 1024)?;
        let manifest: Manifest = yaml_serde::from_slice(&manifest_bytes)
            .map_err(|_| anyhow::anyhow!("expected a release manifest with a CLI contribution"))?;
        ensure!(
            manifest.namespace == self.namespace && manifest.cli.command == self.command,
            "manifest does not declare the requested plugin command"
        );
        let (service, method) = manifest
            .rpc
            .strip_prefix('/')
            .and_then(|path| path.split_once('/'))
            .context("invalid plugin RPC path")?;
        ensure!(
            service
                .rsplit_once('.')
                .is_some_and(|(namespace, _)| namespace == manifest.namespace)
                && !manifest.namespace.starts_with("spitzli."),
            "plugin RPC is outside its extension namespace"
        );

        let descriptors = read(&self.descriptor, DESCRIPTOR_LIMIT)?;
        ensure!(
            digest(&descriptors) == manifest.descriptor_sha256,
            "plugin descriptor digest does not match the manifest"
        );
        let mut pool = DescriptorPool::decode(spitzli_cloud_sdk::DESCRIPTOR)?;
        pool.decode_file_descriptor_set(descriptors.as_slice())?;
        let method = pool
            .get_service_by_name(service)
            .and_then(|service| {
                service
                    .methods()
                    .find(|candidate| candidate.name() == method)
            })
            .context("plugin descriptor does not define the selected RPC")?;
        let input = method.input();
        let field = input
            .fields()
            .next()
            .context("plugin RPC requires a project field")?;
        ensure!(
            !method.is_client_streaming()
                && !method.is_server_streaming()
                && input.fields().len() == 1
                && field.name() == "project"
                && matches!(field.kind(), prost_reflect::Kind::Message(id) if id.full_name() == "spitzli.cloud.v1.ProjectId"),
            "the CLI currently admits unary project-read commands"
        );
        let payload = serde_json::json!({ "project": { "value": self.project } });
        let message = DynamicMessage::deserialize(input, payload)?;
        let deadline = ctx.request_timeout();
        let mut request = ctx.client.request(message, deadline, None)?;
        request.metadata_mut().insert(
            "if-match",
            format!("\"{}\"", digest(&manifest_bytes)).parse()?,
        );
        let mut grpc = tonic::client::Grpc::new(ctx.client.channel())
            .max_decoding_message_size(MESSAGE_LIMIT)
            .max_encoding_message_size(MESSAGE_LIMIT);
        let path: PathAndQuery = manifest.rpc.parse()?;
        let reply = ctx
            .unary(async {
                grpc.ready()
                    .await
                    .map_err(|_| Status::unavailable("Core gRPC channel unavailable"))?;
                grpc.unary(request, path, PluginCodec(method.output()))
                    .await
            })
            .await?;
        if let Some(id) = reply
            .metadata()
            .get("x-request-id")
            .and_then(|value| value.to_str().ok())
        {
            eprintln!("Request ID: {id}");
        }
        ctx.print(&reply.into_inner())
    }
}

struct PluginCodec(MessageDescriptor);

impl Codec for PluginCodec {
    type Encode = DynamicMessage;
    type Decode = DynamicMessage;
    type Encoder = PluginEncoder;
    type Decoder = PluginDecoder;
    fn encoder(&mut self) -> Self::Encoder {
        PluginEncoder
    }
    fn decoder(&mut self) -> Self::Decoder {
        PluginDecoder(self.0.clone())
    }
}

struct PluginEncoder;
struct PluginDecoder(MessageDescriptor);

impl Encoder for PluginEncoder {
    type Item = DynamicMessage;
    type Error = Status;
    fn encode(
        &mut self,
        message: DynamicMessage,
        output: &mut EncodeBuf<'_>,
    ) -> Result<(), Status> {
        message
            .encode(output)
            .map_err(|_| Status::internal("could not encode plugin request"))
    }
}

impl Decoder for PluginDecoder {
    type Item = DynamicMessage;
    type Error = Status;
    fn decode(&mut self, input: &mut DecodeBuf<'_>) -> Result<Option<DynamicMessage>, Status> {
        DynamicMessage::decode(self.0.clone(), input)
            .map(Some)
            .map_err(|_| Status::internal("could not decode plugin response"))
    }
}
