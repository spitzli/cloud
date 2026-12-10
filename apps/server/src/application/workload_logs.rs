use std::{collections::VecDeque, pin::Pin, sync::Arc, time::Duration};

use futures_util::{Stream, StreamExt};
use provider::{
    CALL_TIMEOUT, LOG_FOLLOW_TIMEOUT, LOG_MESSAGE_LIMIT, LOG_TAIL_LIMIT, LogStream, Provider,
};
use serde::Deserialize;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use wire::{
    cloud::{AppId, FailureCode, ProjectId},
    hosting::{LogChannel, RuntimeLogRecord, RuntimeLogRequest},
};

use crate::{
    domain::{App, Error, Project, Result},
    identity::Actor,
    storage::{LogAccessStore, LogTarget},
};

pub const FOLLOW: &str = "apps.logs.v1.follow";
pub const CANCEL: &str = "apps.logs.v1.cancel";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct LogInput {
    pub project: ProjectId,
    pub app: AppId,
    pub tail_lines: Option<u32>,
}

#[derive(Clone)]
pub struct WorkloadLogs {
    store: Arc<dyn LogAccessStore>,
    instance: Arc<str>,
    provider: Arc<dyn Provider>,
    lanes: Arc<Semaphore>,
}

pub type FollowStream = Pin<Box<dyn Stream<Item = Result<RuntimeLogRecord>> + Send>>;

struct Access {
    request_id: String,
    project: Project,
    app: App,
    mode: &'static str,
}

impl Access {
    fn event(&self, outcome: &str) {
        tracing::info!(
            request_id = self.request_id,
            project = self.project.0,
            app = self.app.0,
            mode = self.mode,
            outcome,
            "workload log access"
        );
    }
}

struct Read {
    access: Access,
    target: LogTarget,
    upstream: LogStream,
    _lane: OwnedSemaphorePermit,
}

impl Drop for Read {
    fn drop(&mut self) {
        self.access.event("closed");
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub request_id: String,
    generation: u32,
    records: VecDeque<RuntimeLogRecord>,
    truncated: bool,
}

impl WorkloadLogs {
    pub fn new(
        store: Arc<dyn LogAccessStore>,
        instance: String,
        provider: Arc<dyn Provider>,
    ) -> Self {
        Self {
            store,
            instance: instance.into(),
            provider,
            lanes: Arc::new(Semaphore::new(16)),
        }
    }

    async fn open(
        &self,
        actor: &Actor,
        input: LogInput,
        follow: bool,
        socket: Option<&[u8; 32]>,
    ) -> Result<Read> {
        use crate::storage::StreamSlot;

        let project = Project::parse(Some(input.project))?;
        let app = App::parse(Some(input.app))?;
        let tail_lines = input.tail_lines.unwrap_or(if follow { 0 } else { 50 });
        if tail_lines > LOG_TAIL_LIMIT || (!follow && tail_lines == 0) {
            return Err(Error::invalid("tailLines"));
        }
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| FailureCode::Unavailable)?;
        let request_id = format!("{:032x}", u128::from_be_bytes(random));
        let access = Access {
            request_id,
            project,
            app,
            mode: if follow { "follow" } else { "history" },
        };
        let mut reserving = false;
        let open = async {
            let target = self
                .store
                .workload_log_target(actor, project, app, Some((&access.request_id, access.mode)))
                .await?;
            if target.provider.as_str() != self.instance.as_ref() {
                return Err(FailureCode::Unavailable.into());
            }
            let lane = self
                .lanes
                .clone()
                .try_acquire_owned()
                .map_err(|_| FailureCode::Busy)?;
            if let Some(hash) = socket {
                reserving = true;
                self.store
                    .set_socket_stream(hash, StreamSlot::Logs, Some(project))
                    .await?;
            }
            let upstream = self
                .provider
                .logs(RuntimeLogRequest {
                    project: project.0.to_string(),
                    resource: app.0.to_string(),
                    generation: target.generation,
                    tail_lines,
                    follow,
                    request_id: access.request_id.clone(),
                })
                .await
                .map_err(|_| FailureCode::Unavailable)?;
            Ok::<_, Error>((target, lane, upstream))
        };
        let outcome = tokio::time::timeout(CALL_TIMEOUT, open)
            .await
            .unwrap_or_else(|_| Err(FailureCode::Unavailable.into()));
        match outcome {
            Ok((target, lane, upstream)) => {
                access.event("opened");
                Ok(Read {
                    access,
                    target,
                    upstream,
                    _lane: lane,
                })
            }
            Err(error) => {
                if reserving && let Some(hash) = socket {
                    let _ = self
                        .store
                        .set_socket_stream(hash, StreamSlot::Logs, None)
                        .await;
                }
                access.event(error.code.as_str_name());
                Err(error)
            }
        }
    }

    pub async fn history(&self, actor: &Actor, input: LogInput) -> Result<History> {
        let mut read = self.open(actor, input, false, None).await?;
        let collected: Result<History> = tokio::time::timeout(CALL_TIMEOUT, async {
            // Keep the newest records when the combined history exceeds the response budget.
            let mut records = VecDeque::new();
            let mut bytes = 0;
            let mut truncated = false;
            let mut count = 0;
            while let Some(record) = read.upstream.next().await {
                count += 1;
                if count > LOG_TAIL_LIMIT {
                    return Err(FailureCode::Unavailable.into());
                }
                let record = validate_record(record)?;
                bytes += record_size(&record);
                truncated |= record.truncated;
                records.push_back(record);
                while bytes > 32 * 1024 {
                    let oldest = records.pop_front().ok_or(FailureCode::Unavailable)?;
                    bytes -= record_size(&oldest);
                    truncated = true;
                }
            }
            self.recheck(actor, &read.access, &read.target).await?;
            Ok(History {
                request_id: read.access.request_id.clone(),
                generation: read.target.generation,
                records,
                truncated,
            })
        })
        .await
        .unwrap_or_else(|_| Err(FailureCode::Unavailable.into()));
        read.access.event(
            collected
                .as_ref()
                .map_or_else(|e| e.code.as_str_name(), |_| "complete"),
        );
        collected
    }

    async fn recheck(&self, actor: &Actor, access: &Access, target: &LogTarget) -> Result<()> {
        let current = tokio::time::timeout(
            Duration::from_secs(2),
            self.store
                .workload_log_target(actor, access.project, access.app, None),
        )
        .await
        .map_err(|_| FailureCode::Unavailable)??;
        if &current != target {
            return Err(FailureCode::StaleGeneration.into());
        }
        Ok(())
    }

    pub async fn follow(
        &self,
        actor: Actor,
        input: LogInput,
    ) -> Result<(String, u32, FollowStream)> {
        self.follow_stream(actor, input, None).await
    }

    pub(crate) async fn follow_stream(
        &self,
        actor: Actor,
        input: LogInput,
        socket: Option<&[u8; 32]>,
    ) -> Result<(String, u32, FollowStream)> {
        let mut read = self.open(&actor, input, true, socket).await?;
        let request_id = read.access.request_id.clone();
        let generation = read.target.generation;
        let service = self.clone();
        let records = async_stream::stream! {
            let period = Duration::from_secs(1);
            let mut check = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
            check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let deadline = tokio::time::sleep(LOG_FOLLOW_TIMEOUT);
            tokio::pin!(deadline);
            loop {
                let item = tokio::select! {
                    biased;
                    () = &mut deadline => break,
                    _ = check.tick() => match service.recheck(&actor, &read.access, &read.target).await {
                        Ok(()) => continue,
                        Err(error) => Err(error),
                    },
                    next = read.upstream.next() => match next {
                        Some(record) => match service.recheck(&actor, &read.access, &read.target).await {
                            Ok(()) => validate_record(record),
                            Err(error) => Err(error),
                        },
                        None => break,
                    },
                };
                if let Err(error) = &item {
                    read.access.event(error.code.as_str_name());
                    yield item;
                    return;
                }
                yield item;
            }
            read.access.event("complete");
        };
        Ok((request_id, generation, Box::pin(records)))
    }
}

fn validate_record(
    record: std::result::Result<RuntimeLogRecord, provider::Error>,
) -> Result<RuntimeLogRecord> {
    let record = record.map_err(|_| FailureCode::Unavailable)?;
    if record.message.len() > LOG_MESSAGE_LIMIT
        || record.source.is_empty()
        || record.source.len() > 64
        || record
            .timestamp
            .as_ref()
            .is_some_and(|timestamp| timestamp.len() > 40)
        || !matches!(
            LogChannel::try_from(record.channel),
            Ok(LogChannel::Stdout | LogChannel::Stderr | LogChannel::Combined)
        )
    {
        return Err(FailureCode::Unavailable.into());
    }
    Ok(record)
}

fn record_size(record: &RuntimeLogRecord) -> usize {
    // JSON can escape a byte as a six-character Unicode escape.
    160 + 6
        * (record.message.len()
            + record.source.len()
            + record.timestamp.as_ref().map_or(0, String::len))
}
