//! Private, operator-authorized control of approved plugin processes.
mod catalog;
mod channels;
mod native;
#[cfg(feature = "postgres")]
mod runtime;
mod state;

use super::installation_config::{Admin, authorize, step_up};
use crate::{identity::IdentityBinding, storage::installation_config::PluginControlWrite};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode as Status, header},
    response::{IntoResponse, Response},
    routing::{any, get, post},
};
pub(super) use catalog::Catalog;
use plugin_server::auth::{self, InvocationContext};
use prost_reflect::DynamicMessage;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use state::{Snapshot, Stored};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use wire::plugin_control::{
    InvokeActionRequest, ReleaseRef, plugin_action_client::PluginActionClient,
};

type Outcome<T> = Result<T, Status>;
const BAD: Status = Status::UNPROCESSABLE_ENTITY;
const DOWN: Status = Status::SERVICE_UNAVAILABLE;
const CONFLICT: Status = Status::CONFLICT;
const DENY: Status = Status::FORBIDDEN;
const MISSING: Status = Status::NOT_FOUND;
const METHODS: [&str; 9] = [
    "install",
    "configure",
    "activate",
    "disable",
    "bind",
    "upgrade",
    "uninstall",
    "invoke",
    "diagnostics",
];
fn input<T: DeserializeOwned>(body: &Value, key: &str) -> Outcome<T> {
    serde_json::from_value(body.get(key).ok_or(BAD)?.clone()).map_err(|_| BAD)
}
fn check_fields(body: &Value, keys: &[&str]) -> Outcome<()> {
    if body
        .as_object()
        .is_some_and(|o| o.len() == keys.len() + 2 && keys.iter().all(|k| o.contains_key(*k)))
    {
        Ok(())
    } else {
        Err(BAD)
    }
}
fn now() -> Outcome<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| DOWN)?
        .as_secs())
}
async fn staff<'a>(admin: &'a Admin, h: &HeaderMap) -> Outcome<IdentityBinding<'a>> {
    if h.contains_key(header::ORIGIN)
        || h.get_all(header::AUTHORIZATION).iter().count() > 1
        || h.get_all("x-spitzli-step-up").iter().count() > 1
    {
        return Err(DENY);
    }
    if super::operator_iam::managed(admin) {
        return super::operator_iam::check(admin, h, "operator.plugins.read").await;
    }
    authorize(admin, h).await?.ok_or(DENY)
}
pub(super) fn router() -> Router<Admin> {
    let routes = Router::new()
        .route(
            "/spitzli.plugin.control.v1.PluginControl/{rpc}",
            post(native::grpc),
        )
        .route("/v1/operator/plugin-control/catalog", get(discover))
        .route(
            "/v1/operator/plugin-control/openapi.json",
            get(channels::openapi),
        )
        .route("/v1/operator/plugin-control/ws", get(channels::socket))
        .route("/v1/operator/plugin-control/mcp", any(channels::mcp))
        .route(
            "/spitzli.plugin.control.v1.OperatorGateway/{rpc}",
            post(channels::grpc),
        )
        .route(
            "/v1/operator/plugin-control/{id}/{method}",
            post(post_command),
        );
    #[cfg(feature = "postgres")]
    let routes = routes.route(
        "/v1/operator/plugin-control/webhooks/{id}/{endpoint}",
        post(runtime::receive),
    );
    routes.layer(axum::middleware::map_response(
        |mut response: Response| async move {
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
            response
        },
    ))
}
pub(super) fn startup(admin: &Admin) {
    #[cfg(feature = "postgres")]
    if admin.control.is_some() {
        tokio::spawn(runtime::scheduler(admin.clone()));
    }
    #[cfg(not(feature = "postgres"))]
    let _ = admin;
}
async fn catalog_for(admin: &Admin, headers: &HeaderMap) -> Outcome<Value> {
    staff(admin, headers).await?;
    let c = admin.control.as_ref().ok_or(MISSING)?;
    c.describe(&Snapshot::read(admin).await?)
}
async fn discover(State(admin): State<Admin>, headers: HeaderMap) -> Outcome<Json<Value>> {
    Ok(Json(catalog_for(&admin, &headers).await?))
}
async fn post_command(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Path((id, method)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Outcome<Response> {
    Ok(Json(dispatch(&admin, &headers, &id, &method, body).await?).into_response())
}
struct Call<'a> {
    admin: &'a Admin,
    id: &'a str,
    op: &'a str,
    issuer: &'a str,
    subject: &'a str,
    request: String,
    fingerprint: String,
    epoch: i64,
}
impl Call<'_> {
    fn actor(&self) -> Outcome<IdentityBinding<'_>> {
        IdentityBinding::new(self.issuer, self.subject).map_err(|_| DENY)
    }
    async fn persist(&self, method: &str, doc: Option<&Value>) -> Outcome<String> {
        let status = self
            .admin
            .settings
            .apply_control(
                PluginControlWrite {
                    epoch: self.epoch,
                    id: self.id,
                    operation: self.op,
                    fingerprint: &self.fingerprint,
                    request: &self.request,
                    method,
                    replacement: doc,
                },
                self.actor()?,
            )
            .await
            .map_err(|_| DOWN)?;
        match status.as_str() {
            "admitted" | "pending" | "finished" | "replayed" => Ok(status),
            "invalid" => Err(BAD),
            _ => Err(CONFLICT),
        }
    }
    async fn invoke(
        &self,
        r: &catalog::Release,
        row: &Stored,
        name: &str,
        a: &catalog::Action,
        bytes: Vec<u8>,
    ) -> Outcome<Value> {
        let md = a.input.descriptor.as_ref().ok_or(DOWN)?;
        let out = a.output.descriptor.clone().ok_or(DOWN)?;
        let scope = row.scope.wire().map_err(|_| DENY)?;
        let mut request = tonic::Request::new(InvokeActionRequest {
            installation_id: self.id.into(),
            release: Some(ReleaseRef {
                plugin_id: row.plugin.clone(),
                version: r.manifest.version.to_string(),
                manifest_sha256: hex::decode(&row.digest).map_err(|_| DOWN)?,
            }),
            action: name.into(),
            scope: Some(scope.clone()),
            context: Some(wire::provider_common::RequestContext {
                request_id: self.request.clone(),
            }),
            input: Some(prost_types::Any {
                type_url: format!("type.googleapis.com/{}", md.full_name()),
                value: bytes,
            }),
            operation_id: if a.write {
                self.op.into()
            } else {
                String::new()
            },
        });
        let ctx = InvocationContext {
            issuer: self.issuer.into(),
            subject: self.subject.into(),
            installation_id: self.id.into(),
            action: a.permission.clone(),
            scope: Some(scope),
            request_id: self.request.clone(),
            expires_at_unix_seconds: now()? + 45,
            roles: vec!["operator".into()],
            permissions: vec![a.permission.clone()],
            operation_id: request.get_ref().operation_id.clone(),
        };
        auth::attach(&mut request, &ctx).map_err(|_| DENY)?;
        let mut token =
            tonic::metadata::MetadataValue::try_from(r.token.as_ref()).map_err(|_| DOWN)?;
        token.set_sensitive(true);
        request.metadata_mut().insert("authorization", token);
        if r.settings.descriptor.is_some() {
            let cfg = r.settings.encode(&row.settings).map_err(|_| BAD)?;
            if cfg.len() > 4096 {
                return Err(BAD);
            }
            request.metadata_mut().insert_bin(
                "spitzli-extension-config-bin",
                tonic::metadata::MetadataValue::from_bytes(&cfg),
            );
        }
        let references = row.references()?;
        request.metadata_mut().insert_bin(
            "spitzli-bindings-bin",
            tonic::metadata::MetadataValue::from_bytes(&references),
        );
        request.set_timeout(Duration::from_secs(30));
        let response = PluginActionClient::new(r.channel.clone())
            .max_decoding_message_size(65536)
            .invoke_action(request)
            .await
            .map_err(|e| match e.code() {
                tonic::Code::PermissionDenied => DENY,
                tonic::Code::AlreadyExists | tonic::Code::Aborted => CONFLICT,
                tonic::Code::InvalidArgument => BAD,
                _ => DOWN,
            })?;
        let output = response.into_inner().output.ok_or(DOWN)?;
        if output.type_url != format!("type.googleapis.com/{}", out.full_name()) {
            return Err(Status::BAD_GATEWAY);
        }
        let message = DynamicMessage::decode(out, output.value.as_slice())
            .map_err(|_| Status::BAD_GATEWAY)?;
        let data = serde_json::to_value(message).map_err(|_| DOWN)?;
        a.output.encode(&data).map_err(|_| Status::BAD_GATEWAY)?;
        Ok(data)
    }
}
async fn probe(c: &Catalog, r: &catalog::Release) -> bool {
    c.client
        .get(format!("http://{}/readyz", r.endpoint))
        .send()
        .await
        .is_ok_and(|v| v.status().is_success())
}
async fn live(c: &Catalog, s: &Snapshot, id: &str) -> Outcome<()> {
    use futures_util::{StreamExt, stream};
    let keys = c.ready(s, id)?;
    let ok = stream::iter(keys)
        .map(|key| async move {
            let Ok(r) = c.release(&key, &s.installations[&key]) else {
                return false;
            };
            probe(c, r).await
        })
        .buffer_unordered(8)
        .all(|ok| async move { ok })
        .await;
    if !ok {
        return Err(DOWN);
    }
    Ok(())
}
async fn dispatch(
    admin: &Admin,
    headers: &HeaderMap,
    id: &str,
    method: &str,
    body: Value,
) -> Outcome<Value> {
    if super::operator_iam::managed(admin) && method != "diagnostics" {
        super::operator_iam::check(admin, headers, "operator.plugins.write").await?;
    }
    let actor = staff(admin, headers).await?;
    let c = admin.control.as_ref().ok_or(MISSING)?;
    if !c.approvals.contains_key(id) || !METHODS.contains(&method) {
        return Err(MISSING);
    }
    if !matches!(method, "invoke" | "diagnostics") {
        step_up(admin, headers, &actor).await?
    }
    let op = body["operationId"].as_str().ok_or(BAD)?;
    if op.len() != 32
        || !op
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
    {
        return Err(BAD);
    }
    let mut s = Snapshot::read(admin).await?;
    let call = Call {
        admin,
        id,
        op,
        issuer: actor.issuer(),
        subject: actor.subject(),
        epoch: s.epoch,
        request: super::accounts::request_id().map_err(|_| DOWN)?,
        fingerprint: hex::encode(Sha256::digest(
            serde_json::to_vec(&json!([id, method, body])).map_err(|_| BAD)?,
        )),
    };
    let prior = admin
        .settings
        .control_receipt(id, op, call.actor()?)
        .await
        .map_err(|_| DOWN)?;
    if let Some(record) = prior {
        if record["fingerprint"] != call.fingerprint {
            return Err(CONFLICT);
        }
        if record["finished"] == true {
            return Ok(json!({"revision":record["revision"],"result":{"replayed":true}}));
        }
    }
    if !matches!(method, "invoke" | "diagnostics") {
        let updated = c.transition(&mut s, id, method, &body)?;
        if method == "activate" {
            live(c, &s, id).await?
        }
        let status = call.persist(method, Some(&json!(updated))).await?;
        tracing::info!(installation=id,request_id=%call.request,method,%status,revision=updated.revision,"plugin installation changed");
        return Ok(
            json!({"revision":updated.revision,"result":{"state":updated.state,"replayed":status=="replayed"}}),
        );
    }
    let row = s.get(id)?;
    if body["revision"] != row.revision {
        return Err(CONFLICT);
    }
    let r = c.release(id, row)?;
    if s.unavailable.contains(id) || row.state == "uninstalled" {
        return Err(DENY);
    }
    if method == "diagnostics" {
        check_fields(&body, &[])?;
        let start = Instant::now();
        let healthy = probe(c, r).await;
        let dependencies_ready = match c.ready(&s, id) {
            Err(_) => false,
            Ok(ids) => {
                let mut ready = true;
                for target in ids.iter().filter(|v| v.as_str() != id) {
                    let dep = c.release(target, s.get(target)?)?;
                    if !probe(c, dep).await {
                        ready = false;
                        break;
                    }
                }
                ready
            }
        };
        return Ok(
            json!({"revision":row.revision,"result":{"healthy":healthy,"latencyMs":start.elapsed().as_millis(),"dependenciesReady":dependencies_ready,"version":r.manifest.version.to_string()}}),
        );
    }
    check_fields(&body, &["input", "action"])?;
    let name = body["action"].as_str().ok_or(BAD)?;
    let a = r.actions.get(name).ok_or(MISSING)?;
    if !row.grants.contains(&a.permission) {
        return Err(DENY);
    }
    let bytes = a.input.encode(&body["input"]).map_err(|_| BAD)?;
    live(c, &s, id).await?;
    if a.write && call.persist("invoke", None).await? == "replayed" {
        return Ok(json!({"revision":row.revision,"result":{"replayed":true}}));
    }
    let result = if a.runtime {
        #[cfg(feature = "postgres")]
        {
            c.approvals[id]
                .runtime
                .as_ref()
                .ok_or(DENY)?
                .run(&call.request, name, body["input"].clone(), op)
                .await?
        }
        #[cfg(not(feature = "postgres"))]
        {
            return Err(DENY);
        }
    } else {
        call.invoke(r, row, name, a, bytes).await?
    };
    // A disable, grant change or credential expiry during IO fences disclosure.
    staff(admin, headers).await?;
    let after = Snapshot::read(admin).await?;
    if after.epoch != s.epoch || c.ready(&after, id).is_err() {
        return Err(CONFLICT);
    }
    if a.write {
        call.persist("finish", None).await?;
    }
    tracing::info!(request_id=%call.request,installation=id,action=name,write=a.write,"plugin action confirmed");
    Ok(json!({"revision":row.revision,"result":result}))
}
