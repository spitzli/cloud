use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, header},
    response::Response,
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use wire::{BINDINGS, WATCH_SOCKET, WEBSOCKET_PROTOCOL, cloud::FailureCode};

use crate::{
    application::api::{Api, decode},
    domain::{Error, Result},
    extension::Dispatcher,
    identity::{Actor, Identity},
};

#[derive(Clone)]
struct Socket {
    api: Api,
    extension: Option<Arc<Dispatcher>>,
    identity: Identity,
    origin: Arc<str>,
    tickets: Arc<Mutex<HashMap<String, (Instant, Actor)>>>,
    connections: Arc<tokio::sync::Semaphore>,
}

pub fn router(
    api: Api,
    identity: Identity,
    origin: String,
    extension: Option<Arc<Dispatcher>>,
) -> Router {
    Router::new()
        .route("/v1/socket-ticket", post(ticket))
        .route("/v1/socket", get(upgrade))
        .with_state(Socket {
            api,
            extension,
            identity,
            origin: origin.into(),
            tickets: Arc::new(Mutex::new(HashMap::new())),
            connections: Arc::new(tokio::sync::Semaphore::new(128)),
        })
}

fn check_origin(socket: &Socket, headers: &HeaderMap) -> Result<()> {
    if headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        == Some(&socket.origin)
    {
        Ok(())
    } else {
        Err(FailureCode::Forbidden.into())
    }
}

async fn ticket(
    State(socket): State<Socket>,
    headers: HeaderMap,
) -> Result<impl axum::response::IntoResponse> {
    check_origin(&socket, &headers)?;
    let actor = socket.identity.header(&headers, false).await?;
    let mut tickets = socket.tickets.lock().await;
    tickets.retain(|_, (time, _)| time.elapsed() < Duration::from_secs(30));
    if tickets.len() >= 512 {
        return Err(FailureCode::Unavailable.into());
    }
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| FailureCode::Unavailable)?;
    let ticket = URL_SAFE_NO_PAD.encode(random);
    tickets.insert(ticket.clone(), (Instant::now(), actor));
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"ticket":ticket, "expiresIn":30})),
    ))
}

async fn upgrade(
    State(socket): State<Socket>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    check_origin(&socket, &headers)?;
    let protocols = headers
        .get(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !protocols
        .split(',')
        .map(str::trim)
        .any(|protocol| protocol == WEBSOCKET_PROTOCOL)
    {
        return Err(Error::invalid("subprotocol"));
    }
    let ticket = protocols
        .split(',')
        .map(str::trim)
        .find_map(|value| value.strip_prefix("ticket."))
        .ok_or(FailureCode::Unauthenticated)?;
    let permit = socket
        .connections
        .try_acquire_owned()
        .map_err(|_| FailureCode::Unavailable)?;
    let (time, actor) = socket
        .tickets
        .lock()
        .await
        .remove(ticket)
        .ok_or(FailureCode::Unauthenticated)?;
    if time.elapsed() >= Duration::from_secs(30) {
        return Err(FailureCode::Unauthenticated.into());
    }
    actor.require_active()?;
    Ok(upgrade
        .protocols([WEBSOCKET_PROTOCOL])
        .max_frame_size(16_384)
        .max_message_size(16_384)
        .write_buffer_size(0)
        .max_write_buffer_size(64 * 1024)
        .on_upgrade(move |stream| async move {
            let _permit = permit;
            session(socket.api, actor, stream, socket.extension).await;
        }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Command {
    id: String,
    operation: String,
    input: Value,
    idempotency_key: Option<String>,
}

async fn send(stream: &mut WebSocket, value: Value) -> bool {
    write(stream, Message::Text(value.to_string().into())).await
}

async fn write(stream: &mut WebSocket, message: Message) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_secs(2), stream.send(message)).await,
        Ok(Ok(()))
    )
}

async fn session(
    api: Api,
    actor: Actor,
    mut stream: WebSocket,
    extension: Option<Arc<Dispatcher>>,
) {
    type Watch = std::pin::Pin<
        Box<dyn futures_util::Stream<Item = Result<wire::cloud::OperationEvent>> + Send>,
    >;
    let mut watch: Option<(String, Watch)> = None;
    let mut timer = tokio::time::interval(Duration::from_secs(5));
    let mut last_pong = Instant::now();
    loop {
        tokio::select! {
            frame = stream.recv() => {
                match frame {
                    Some(Ok(Message::Pong(_))) => last_pong = Instant::now(),
                    Some(Ok(Message::Ping(_))) => {},
                    Some(Ok(Message::Text(text))) => {
                        let Ok(command) = serde_json::from_str::<Command>(&text) else {
                            if !send(&mut stream, json!({"type":"error","error":Error::invalid("frame").wire()})).await { break; }
                            continue;
                        };
                        if command.id.is_empty() || command.id.len() > 64 { break; }
                        let (response, request_id) = if let Some(extension) = &extension
                            && command.operation == extension.socket_operation() {
                            if extension.conceals_from(Some(&actor)).await {
                                (Err(FailureCode::NotFound.into()), None)
                            } else {
                                match extension.invoke_json(&actor, "websocket", command.input, command.idempotency_key.is_some()).await {
                                    Ok((request_id, result)) => (result, Some(request_id)),
                                    Err(error) => (Err(error), None),
                                }
                            }
                        } else { (match command.operation.as_str() {
                            "operations.v1.cancel" => { watch = None; Ok(json!({})) }
                            WATCH_SOCKET if watch.is_some() => Err(FailureCode::Busy.into()),
                            WATCH_SOCKET => decode(command.input).map(|input| {
                                watch = Some((command.id.clone(), Box::pin(api.watch(actor.clone(), input))));
                                json!({})
                            }),
                            operation => match BINDINGS.iter().find(|binding| binding.socket == operation) {
                                Some(binding) => api.json(&actor, binding.method, command.idempotency_key.as_deref(), command.input).await,
                                None => Err(FailureCode::NotFound.into()),
                            },
                        }, None) };
                        let mut value = match response {
                            Ok(result) => json!({"type":"result","id":command.id,"result":result}),
                            Err(error) => json!({"type":"error","id":command.id,"error":error.wire()}),
                        };
                        if let Some(request_id) = request_id {
                            value["requestId"] = json!(request_id);
                        }
                        if !send(&mut stream, value).await { break; }
                    }
                    _ => break,
                }
            }
            next = async {
                if let Some((id, stream)) = &mut watch {
                    (id.clone(), stream.next().await)
                } else {
                    std::future::pending().await
                }
            } => {
                let (id, event) = next;
                let value = match event {
                    Some(Ok(event)) => json!({"type":"event","id":id,"event":event}),
                    Some(Err(error)) => { watch = None; json!({"type":"error","id":id,"error":error.wire()}) }
                    None => { watch = None; json!({"type":"complete","id":id}) }
                };
                if !send(&mut stream, value).await { break; }
            }
            _ = timer.tick() => {
                if actor.require_active().is_err() || last_pong.elapsed() > Duration::from_secs(20)
                    || !write(&mut stream, Message::Ping(Default::default())).await { break; }
            }
        }
    }
}
