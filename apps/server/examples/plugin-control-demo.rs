//! Loopback plugin fixture. The bounded replay store lasts for one test
//! process. A production writer must persist the result with its effect.
use anyhow::ensure;
use plugin_server::{PluginServer, auth, shutdown_signal};
use prost::Message;
use prost_types::Any;
use std::{collections::BTreeMap, env, sync::Mutex};
use tonic::{Request, Response, Status};
use wire::plugin_control::{
    ActionResult, InvokeActionRequest,
    plugin_action_server::{PluginAction, PluginActionServer},
};

// Mirrors examples/plugin-control/demo.proto. The host checks the descriptor
// before delivery, and this separate provider checks the Any discriminator.
#[derive(Clone, PartialEq, Message)]
struct Input {
    #[prost(string, tag = "1")]
    name: String,
}
#[derive(Clone, PartialEq, Message)]
struct Output {
    #[prost(string, tag = "1")]
    greeting: String,
}
#[derive(Clone, PartialEq, Message)]
struct Settings {
    #[prost(string, tag = "1")]
    prefix: String,
}

struct Saved {
    issuer: String,
    subject: String,
    input: Vec<u8>,
    reply: ActionResult,
}
type ReleaseOperation = (Vec<u8>, String);
struct Notes {
    installation: String,
    saved: Mutex<BTreeMap<ReleaseOperation, Saved>>,
}
#[tonic::async_trait]
impl PluginAction for Notes {
    async fn invoke_action(
        &self,
        request: Request<InvokeActionRequest>,
    ) -> Result<Response<ActionResult>, Status> {
        let ctx = auth::require(
            &request,
            &self.installation,
            "notes.greet",
            &auth::installation(),
            true,
        )?;
        let envelope = request.get_ref();
        if request.metadata().contains_key("authorization")
            || request.metadata().contains_key("spitzli-invocation-bin")
            || envelope.installation_id != self.installation
            || envelope.action != "greet"
            || envelope.scope != ctx.scope
            || envelope.operation_id != ctx.operation_id
            || envelope
                .context
                .as_ref()
                .is_none_or(|c| c.request_id != ctx.request_id)
        {
            return Err(Status::permission_denied("invalid action binding"));
        }
        let release = envelope
            .release
            .as_ref()
            .filter(|r| {
                !r.plugin_id.is_empty() && !r.version.is_empty() && r.manifest_sha256.len() == 32
            })
            .ok_or_else(|| Status::invalid_argument("missing release pin"))?;
        let input = envelope
            .input
            .as_ref()
            .filter(|i| {
                i.type_url == "type.googleapis.com/example.notes.v1.Input" && i.value.len() <= 1024
            })
            .ok_or_else(|| Status::invalid_argument("invalid input type"))?;
        let name = Input::decode(input.value.as_slice())
            .map_err(|_| Status::invalid_argument("invalid input"))?
            .name;
        if name.trim().is_empty() || name.chars().any(char::is_control) {
            return Err(Status::invalid_argument("invalid name"));
        }
        let key = (release.encode_to_vec(), ctx.operation_id.clone());
        let mut saved = self
            .saved
            .lock()
            .map_err(|_| Status::unavailable("fixture unavailable"))?;
        if let Some(record) = saved.get(&key) {
            if record.input != input.value
                || record.issuer != ctx.issuer
                || record.subject != ctx.subject
            {
                return Err(Status::already_exists("conflicting action replay"));
            }
            return Ok(Response::new(record.reply.clone()));
        }
        if saved.len() >= 1024 {
            return Err(Status::resource_exhausted(
                "fixture replay capacity reached",
            ));
        }
        let mut configs = request
            .metadata()
            .get_all_bin("spitzli-extension-config-bin")
            .iter();
        let bad_config = || Status::invalid_argument("invalid greeting settings");
        let prefix = match configs.next() {
            None => "Hello ".to_owned(),
            Some(value) => {
                let data = value.to_bytes().map_err(|_| bad_config())?;
                if data.len() > 1024 || configs.next().is_some() {
                    return Err(bad_config());
                }
                Settings::decode(data).map_err(|_| bad_config())?.prefix
            }
        };
        let reply = ActionResult {
            output: Some(Any {
                type_url: "type.googleapis.com/example.notes.v1.Output".into(),
                value: Output {
                    greeting: prefix + &name,
                }
                .encode_to_vec(),
            }),
        };
        saved.insert(
            key,
            Saved {
                issuer: ctx.issuer.clone(),
                subject: ctx.subject.clone(),
                input: input.value.clone(),
                reply: reply.clone(),
            },
        );
        tracing::info!(request_id=%ctx.request_id,"greeting accepted");
        Ok(Response::new(reply))
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(std::io::stderr)
        .init();
    let installation = env::var("PLUGIN_INSTALLATION")?;
    ensure!(
        wire::id::parse(&installation).is_some(),
        "invalid installation"
    );
    let gateway = env::var("PLUGIN_GATEWAY_TOKEN")?;
    let mut unused = [0u8; 32];
    getrandom::fill(&mut unused).map_err(|_| anyhow::anyhow!("could not initialize fixture"))?;
    let server = PluginServer::bind(env::var("PLUGIN_LISTEN")?.parse()?, &hex::encode(unused))
        .await?
        .add_gateway_service(
            &gateway,
            PluginActionServer::new(Notes {
                installation,
                saved: Mutex::default(),
            })
            .max_decoding_message_size(16384),
        )?;
    server
        .serve(async {
            let _ = shutdown_signal().await;
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};
    use tonic::{Code, metadata::MetadataValue};
    use wire::{
        plugin_control::{InvocationContext, ReleaseRef, plugin_action_client::PluginActionClient},
        provider_common::RequestContext,
    };

    #[tokio::test]
    async fn greeting_replays_without_disclosing_credentials() {
        let installation = "9007199254740993";
        let secret = "test-gateway-fixture-only-0123456789abcdef";
        let server = PluginServer::bind(
            "127.0.0.1:0".parse().unwrap(),
            "unused-fixture-credential-0123456789abcdef",
        )
        .await
        .unwrap()
        .add_gateway_service(
            secret,
            PluginActionServer::new(Notes {
                installation: installation.into(),
                saved: Mutex::default(),
            }),
        )
        .unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let (tx, rx) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(server.serve(async {
            let _ = rx.await;
        }));
        let mut client = PluginActionClient::connect(url).await.unwrap();
        let request = |name: &str, prefix: &str, op: &str| {
            let scope = Some(auth::installation());
            let request_id = "f".repeat(32);
            let mut req = Request::new(InvokeActionRequest {
                installation_id: installation.into(),
                release: Some(ReleaseRef {
                    plugin_id: "notes".into(),
                    version: "1.0.0".into(),
                    manifest_sha256: vec![1; 32],
                }),
                action: "greet".into(),
                scope,
                input: Some(Any {
                    type_url: "type.googleapis.com/example.notes.v1.Input".into(),
                    value: Input { name: name.into() }.encode_to_vec(),
                }),
                context: Some(RequestContext {
                    request_id: request_id.clone(),
                }),
                operation_id: op.into(),
            });
            let decision = InvocationContext {
                issuer: "https://identity.test".into(),
                subject: "person".into(),
                installation_id: installation.into(),
                action: "notes.greet".into(),
                scope: Some(auth::installation()),
                request_id,
                expires_at_unix_seconds: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_secs()
                    + 60,
                roles: vec![],
                permissions: vec!["notes.greet".into()],
                operation_id: op.into(),
            };
            auth::attach(&mut req, &decision).unwrap();
            req.metadata_mut()
                .insert("authorization", format!("Bearer {secret}").parse().unwrap());
            req.metadata_mut().insert_bin(
                "spitzli-extension-config-bin",
                MetadataValue::from_bytes(
                    &Settings {
                        prefix: prefix.into(),
                    }
                    .encode_to_vec(),
                ),
            );
            req
        };
        let invoke = |result: Response<ActionResult>| {
            let msg = result.into_inner().output.unwrap();
            assert_eq!(msg.type_url, "type.googleapis.com/example.notes.v1.Output");
            let greeting = Output::decode(msg.value.as_slice()).unwrap().greeting;
            assert!(!greeting.contains(secret));
            greeting
        };
        assert_eq!(
            invoke(
                client
                    .invoke_action(request("Ada", "Hi ", "first"))
                    .await
                    .unwrap()
            ),
            "Hi Ada"
        );
        assert_eq!(
            invoke(
                client
                    .invoke_action(request("Ada", "Hallo ", "first"))
                    .await
                    .unwrap()
            ),
            "Hi Ada"
        );
        assert_eq!(
            invoke(
                client
                    .invoke_action(request("Ada", "Hallo ", "second"))
                    .await
                    .unwrap()
            ),
            "Hallo Ada"
        );
        assert_eq!(
            client
                .invoke_action(request("Other", "Hi ", "first"))
                .await
                .unwrap_err()
                .code(),
            Code::AlreadyExists
        );
        let mut mismatch = request("Ada", "Hi ", "third");
        mismatch.get_mut().operation_id = "different".into();
        assert_eq!(
            client.invoke_action(mismatch).await.unwrap_err().code(),
            Code::PermissionDenied
        );
        tx.send(()).unwrap();
        task.await.unwrap().unwrap();
    }
}
