use super::http::HttpResult;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    extract::{
        State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket, close_code},
    },
    http::{HeaderMap, header},
    response::Response,
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use wire::{
    BINDINGS, WATCH_SOCKET, WEBSOCKET_PROTOCOL,
    cloud::{FailureCode, GetOperationRequest, ListEventsRequest},
};

use crate::{
    application::{
        api::{Api, decode},
        workload_logs::{self, WorkloadLogs},
    },
    domain::{Error, Project, Result},
    extension::Dispatcher,
    identity::{Actor, Identity},
    storage::{CoreStore, StreamSlot, socket_sessions::SocketSessionStore},
};

#[derive(Clone)]
struct Socket {
    api: Api,
    extensions: Arc<[Arc<Dispatcher>]>,
    logs: Option<WorkloadLogs>,
    identity: Identity,
    origin: Arc<str>,
    store: Arc<dyn SocketSessionStore>,
    connections: Arc<tokio::sync::Semaphore>,
    stop: watch::Receiver<()>,
}

pub fn router(
    store: Arc<dyn CoreStore>,
    identity: Identity,
    origin: String,
    extensions: Arc<[Arc<Dispatcher>]>,
    logs: Option<WorkloadLogs>,
    stop: watch::Receiver<()>,
    connections: Arc<tokio::sync::Semaphore>,
) -> Router {
    Router::new()
        .route("/v1/socket-ticket", post(ticket))
        .route("/v1/socket", get(upgrade))
        .with_state(Socket {
            api: Api::new(store.clone()),
            extensions,
            logs,
            identity,
            origin: origin.into(),
            store,
            connections,
            stop,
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
) -> HttpResult<impl axum::response::IntoResponse> {
    check_origin(&socket, &headers)?;
    let actor = socket.identity.header(&headers, false).await?;
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| FailureCode::Unavailable)?;
    let ticket = URL_SAFE_NO_PAD.encode(random);
    socket
        .store
        .issue_socket_ticket(
            &Sha256::digest(ticket.as_bytes()).into(),
            &socket.origin,
            &actor,
        )
        .await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"ticket":ticket, "expiresIn":30})),
    ))
}

async fn upgrade(
    State(socket): State<Socket>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> HttpResult<Response> {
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
        return Err(Error::invalid("subprotocol").into());
    }
    let ticket = protocols
        .split(',')
        .map(str::trim)
        .find_map(|value| value.strip_prefix("ticket."))
        .filter(|value| value.len() == 43)
        .ok_or(FailureCode::Unauthenticated)?;
    let hash = Sha256::digest(ticket.as_bytes()).into();
    let permit = socket
        .connections
        .clone()
        .try_acquire_owned()
        .map_err(|_| FailureCode::Unavailable)?;
    let actor = socket
        .store
        .redeem_socket_ticket(&hash, &socket.origin)
        .await?;
    let failed_store = socket.store.clone();
    Ok(upgrade
        .protocols([WEBSOCKET_PROTOCOL])
        .max_frame_size(16_384)
        .max_message_size(16_384)
        .write_buffer_size(0)
        .max_write_buffer_size(64 * 1024)
        .on_failed_upgrade(move |_| {
            tokio::spawn(async move { release_session(failed_store.as_ref(), &hash).await });
        })
        .on_upgrade(move |stream| async move {
            let _permit = permit;
            session(socket.clone(), hash, actor, stream).await;
            release_session(socket.store.as_ref(), &hash).await;
        }))
}

async fn release_session(store: &dyn SocketSessionStore, hash: &[u8; 32]) {
    if !matches!(
        tokio::time::timeout(Duration::from_secs(2), store.close_socket_session(hash)).await,
        Ok(Ok(()))
    ) {
        tracing::warn!("WebSocket session release deferred to lease expiry");
    }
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

async fn session(socket: Socket, hash: [u8; 32], actor: Actor, mut stream: WebSocket) {
    let Socket {
        api,
        extensions,
        logs,
        store,
        mut stop,
        ..
    } = socket;
    type Watch = std::pin::Pin<
        Box<dyn futures_util::Stream<Item = Result<wire::cloud::OperationEvent>> + Send>,
    >;
    let mut watch: Option<(String, Watch)> = None;
    let mut follow: Option<(String, String, workload_logs::FollowStream)> = None;
    let mut timer = tokio::time::interval(Duration::from_secs(5));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_pong = Instant::now();
    let mut last_renewal = Instant::now();
    loop {
        if last_renewal.elapsed() >= Duration::from_secs(20) {
            break;
        }
        tokio::select! {
            _ = stop.changed() => {
                write(&mut stream, Message::Close(Some(CloseFrame {
                    code: close_code::RESTART, reason: "service restart".into(),
                }))).await;
                break;
            }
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
                        let dispatch = async { if let Some(extension) = extensions.iter()
                            .find(|extension| command.operation == extension.socket_operation()) {
                            if extension.conceals_from(Some(&actor)).await {
                                (Err(FailureCode::NotFound.into()), None)
                            } else {
                                match extension.invoke_json(&actor, "websocket", command.input, command.idempotency_key.is_some()).await {
                                    Ok((request_id, result)) => (result, Some(request_id)),
                                    Err(error) => (Err(error), None),
                                }
                            }
                        } else { (match command.operation.as_str() {
                            "operations.v1.cancel" => {
                                if watch.is_some() {
                                    store.set_socket_stream(&hash, StreamSlot::Watch, None).await.map(|()| { watch = None; json!({}) })
                                } else { Ok(json!({})) }
                            }
                            workload_logs::CANCEL => {
                                if follow.is_some() {
                                    store.set_socket_stream(&hash, StreamSlot::Logs, None).await.map(|()| { follow = None; json!({}) })
                                } else { Ok(json!({})) }
                            }
                            workload_logs::FOLLOW if follow.is_some() => Err(FailureCode::Busy.into()),
                            workload_logs::FOLLOW => {
                                async {
                                    let input: workload_logs::LogInput = decode(command.input)?;
                                    let logs = logs.as_ref().ok_or(FailureCode::Unavailable)?;
                                    let (request_id, generation, records) = logs.follow_stream(actor.clone(), input, Some(&hash)).await?;
                                    follow = Some((command.id.clone(), request_id.clone(), records));
                                    Ok(json!({ "requestId": request_id, "generation": generation }))
                                }.await
                            }
                            WATCH_SOCKET if watch.is_some() => Err(FailureCode::Busy.into()),
                            WATCH_SOCKET => async {
                                let input: ListEventsRequest = decode(command.input)?;
                                let project = Project::parse(input.project.clone())?;
                                api.operation(&actor, GetOperationRequest {
                                    project: input.project.clone(), operation: input.operation.clone(),
                                }).await?;
                                store.set_socket_stream(&hash, StreamSlot::Watch, Some(project)).await?;
                                watch = Some((command.id.clone(), Box::pin(api.watch(actor.clone(), input))));
                                Ok(json!({}))
                            }.await,
                            operation => match BINDINGS.iter().find(|binding| binding.socket == operation) {
                                Some(binding) => api.json(&actor, binding.method, command.idempotency_key.as_deref(), command.input).await,
                                None => Err(FailureCode::NotFound.into()),
                            },
                        }, None) } };
                        let Ok((response, request_id)) = tokio::time::timeout(Duration::from_secs(8), dispatch).await else { break; };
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
                if !matches!(&event, Some(Ok(_))) &&
                    !matches!(tokio::time::timeout(Duration::from_secs(2),
                        store.set_socket_stream(&hash, StreamSlot::Watch, None)).await, Ok(Ok(()))) { break; }
                let value = match event {
                    Some(Ok(event)) => json!({"type":"event","id":id,"event":event}),
                    Some(Err(error)) => { watch = None; json!({"type":"error","id":id,"error":error.wire()}) }
                    None => { watch = None; json!({"type":"complete","id":id}) }
                };
                if !send(&mut stream, value).await { break; }
            }
            next = async {
                if let Some((id, request_id, records)) = &mut follow {
                    (id.clone(), request_id.clone(), records.next().await)
                } else {
                    std::future::pending().await
                }
            } => {
                let (id, request_id, record) = next;
                if !matches!(&record, Some(Ok(_))) &&
                    !matches!(tokio::time::timeout(Duration::from_secs(2),
                        store.set_socket_stream(&hash, StreamSlot::Logs, None)).await, Ok(Ok(()))) { break; }
                let value = match record {
                    Some(Ok(record)) => json!({"type":"event","id":id,"requestId":request_id,"event":record}),
                    Some(Err(error)) => { follow = None; json!({"type":"error","id":id,"requestId":request_id,"error":error.wire()}) }
                    None => { follow = None; json!({"type":"complete","id":id,"requestId":request_id}) }
                };
                if !send(&mut stream, value).await { break; }
            }
            _ = timer.tick() => {
                let renewal_started = Instant::now();
                if actor.require_active().is_err() || last_pong.elapsed() > Duration::from_secs(20) { break; }
                match tokio::time::timeout(Duration::from_secs(2), store.renew_socket_session(&hash)).await {
                    Ok(Ok(())) => last_renewal = renewal_started,
                    Ok(Err(Error { code: FailureCode::Unauthenticated, .. })) => break,
                    _ => {}
                }
                if !write(&mut stream, Message::Ping(Default::default())).await { break; }
            }
        }
    }
}
