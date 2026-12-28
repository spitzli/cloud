//! Exercise the real private operator gRPC service on a disposable deployment.
use anyhow::{Context, ensure};
use prost::Message;
use wire::plugin_control::{self as pb, plugin_control_client::PluginControlClient};
#[derive(Clone, PartialEq, Message)]
struct NotesSettings {
    #[prost(string, tag = "1")]
    prefix: String,
}
use serde_json::{Value, json};
use std::{env, net::SocketAddr, time::Duration};
use tonic::{Code, Request, metadata::MetadataValue, transport::Endpoint};
use wire::plugin_control::{
    CatalogRequest, DispatchRequest, operator_gateway_client::OperatorGatewayClient,
};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let base = env::var("PLUGIN_CORE_URL")?;
    let endpoint: SocketAddr = base
        .strip_prefix("http://")
        .context("local HTTP/2 endpoint required")?
        .parse()?;
    ensure!(
        endpoint.ip().is_loopback() && endpoint.port() > 0,
        "local fixture required"
    );
    let id = env::var("PLUGIN_INSTALLATION")?;
    ensure!(wire::id::parse(&id).is_some(), "invalid installation");
    let mut token: MetadataValue<_> = format!("Bearer {}", env::var("PLUGIN_ACCESS_TOKEN")?)
        .parse()
        .map_err(|_| anyhow::anyhow!("invalid fixture credential"))?;
    token.set_sensitive(true);
    let channel = Endpoint::from_shared(base)?
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .connect()
        .await?;
    let mut anon = OperatorGatewayClient::new(channel.clone());
    ensure!(
        matches!(anon.catalog(CatalogRequest{}).await,Err(s) if matches!(s.code(),Code::Unauthenticated|Code::PermissionDenied)),
        "anonymous Catalog was not denied"
    );
    let authorize = move |mut req: Request<()>| {
        req.metadata_mut().insert("authorization", token.clone());
        Ok(req)
    };
    let mut native = PluginControlClient::with_interceptor(channel.clone(), authorize.clone());
    let mut anonymous_native = PluginControlClient::new(channel.clone());
    let mut client = OperatorGatewayClient::with_interceptor(channel, authorize);
    let bytes = client
        .catalog(CatalogRequest {})
        .await
        .map_err(|s| anyhow::anyhow!("Catalog failed: {:?}", s.code()))?
        .into_inner()
        .catalog_json;
    let catalog: Value = serde_json::from_slice(&bytes)?;
    let item = catalog["items"]
        .as_array()
        .and_then(|items| items.iter().find(|row| row["id"] == id))
        .context("missing installation")?;
    let revision = item["revision"].as_i64().context("missing revision")?;
    ensure!(item["state"] == "active", "inactive fixture");
    let read = pb::ReadInstallationRequest {
        installation_id: id.clone(),
    };
    ensure!(
        matches!(anonymous_native.read_installation(read.clone()).await,Err(s) if matches!(s.code(),Code::Unauthenticated|Code::PermissionDenied)),
        "anonymous installation read was not denied"
    );
    let row = native
        .read_installation(read)
        .await
        .map_err(|s| anyhow::anyhow!("ReadInstallation failed: {:?}", s.code()))?
        .into_inner();
    ensure!(
        row.installation_id == id
            && row.revision == u64::try_from(revision)?
            && row.state() == pb::InstallationState::Active
            && row.scope.as_ref() == Some(&plugin_server::auth::installation())
            && row
                .release
                .as_ref()
                .is_some_and(|r| r.plugin_id == item["plugin"]
                    && r.version == item["version"]
                    && r.manifest_sha256.len() == 32
                    && hex::encode(&r.manifest_sha256) == item["digest"]),
        "installation metadata mismatch"
    );
    ensure!(
        row.grants
            .iter()
            .any(|g| g.capability == "notes.greet" && g.scope == row.scope),
        "missing greeting permission"
    );
    let mut request = pb::ReadConfigurationRequest {
        installation_id: id.clone(),
        scope: Some(pb::Scope {
            target: Some(pb::scope::Target::ProjectId("42".into())),
        }),
    };
    ensure!(
        matches!(native.read_configuration(request.clone()).await,Err(s) if s.code()==Code::PermissionDenied),
        "foreign configuration scope accepted"
    );
    request.scope = row.scope.clone();
    let config = native
        .read_configuration(request)
        .await
        .map_err(|s| anyhow::anyhow!("ReadConfiguration failed: {:?}", s.code()))?
        .into_inner();
    ensure!(
        config.installation_id == id
            && config.revision == row.revision
            && config.scope == row.scope,
        "configuration binding mismatch"
    );
    let settings = config.settings.context("settings missing")?;
    let schema = settings.schema.context("settings schema missing")?;
    let values = settings.values.context("settings values missing")?;
    ensure!(
        schema.version == 1
            && schema.message_type == "example.notes.v1.Settings"
            && schema.descriptor_sha256.len() == 32
            && settings.secrets.is_empty()
            && values.type_url == "type.googleapis.com/example.notes.v1.Settings"
            && NotesSettings::decode(values.value.as_slice())?.prefix == "Hallo ",
        "incorrect typed configuration"
    );
    println!("PluginControl scoped installation and configuration reads passed.");
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| anyhow::anyhow!("randomness unavailable"))?;
    let req = DispatchRequest {
        installation_id: id,
        method: "invoke".into(),
        request_json: serde_json::to_vec(&json!({
 "revision":revision,"operationId":hex::encode(bytes),"action":"greet","input":{"name":"Tonic"}}))?,
    };
    ensure!(
        matches!(anon.dispatch(req.clone()).await,Err(s) if matches!(s.code(),Code::Unauthenticated|Code::PermissionDenied)),
        "anonymous Dispatch was not denied"
    );
    let output = client
        .dispatch(req)
        .await
        .map_err(|s| anyhow::anyhow!("Dispatch failed: {:?}", s.code()))?
        .into_inner()
        .result_json;
    let doc: Value = serde_json::from_slice(&output)?;
    ensure!(
        doc["revision"] == revision && doc["result"]["greeting"] == "Hallo Tonic",
        "greeting or revision mismatch"
    );
    println!("OperatorGateway gRPC catalog, denial and dispatch passed.");
    Ok(())
}
