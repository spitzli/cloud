use futures_util::{StreamExt, io::AsyncBufReadExt, stream::select_all};
use k8s_openapi::{api::apps::v1::ReplicaSet, apimachinery::pkg::apis::meta::v1::ObjectMeta};
use kube::{Client, api::LogParams};
use sha2::{Digest, Sha256};
use wire::private::{LogChannel, RuntimeLogRecord, RuntimeLogRequest};

use super::*;

struct LogSource {
    pod: String,
    uid: String,
}

impl Kubernetes {
    pub(super) async fn runtime_logs(
        &self,
        input: RuntimeLogRequest,
    ) -> Result<provider::LogStream, Error> {
        if input.generation == 0
            || input.tail_lines > provider::LOG_TAIL_LIMIT
            || input.request_id.len() != 32
            || !input
                .request_id
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(Error::Invalid);
        }
        let target = self.target(&input.project, &input.resource).await?;
        let lane = self
            .log_lanes
            .clone()
            .try_acquire_owned()
            .map_err(|_| Error::Unavailable)?;
        let workload = target.get().await?.ok_or(Error::Unavailable)?;
        if is_deleted(&workload)? || generation(&workload)? != input.generation {
            return Err(Error::Unavailable);
        }
        let uid = workload.metadata.uid.ok_or(Error::Unavailable)?;
        let selector = format!("{},{GENERATION}={}", target.selector(), input.generation);
        let pods = target
            .pods
            .list(&ListParams::default().labels(&selector).limit(41))
            .await
            .map_err(unavailable)?;
        if pods.metadata.continue_.is_some() {
            return Err(Error::Unavailable);
        }
        let sets = Api::<ReplicaSet>::namespaced(self.client.clone(), target.namespace);
        let mut verified_sets = BTreeMap::new();
        let mut sources = Vec::new();
        for pod in pods.items {
            if pod.metadata.deletion_timestamp.is_some() {
                continue;
            }
            let running = pod
                .status
                .as_ref()
                .and_then(|status| status.container_statuses.as_ref())
                .is_some_and(|statuses| {
                    statuses.iter().any(|status| {
                        status.name == CONTAINER
                            && status.state.as_ref().is_some_and(|state| {
                                state.running.is_some() || state.terminated.is_some()
                            })
                    })
                });
            if !running {
                continue;
            }
            let set = owner(&pod.metadata, "ReplicaSet")?;
            if !verified_sets.contains_key(&set.name) {
                let object = sets.get(&set.name).await.map_err(unavailable)?;
                if owner(&object.metadata, "Deployment")?.uid != uid {
                    return Err(Error::Unavailable);
                }
                verified_sets.insert(
                    set.name.clone(),
                    object.metadata.uid.ok_or(Error::Unavailable)?,
                );
            }
            if verified_sets.get(&set.name) != Some(&set.uid) {
                return Err(Error::Unavailable);
            }
            sources.push(LogSource {
                pod: pod.metadata.name.ok_or(Error::Unavailable)?,
                uid: pod.metadata.uid.ok_or(Error::Unavailable)?,
            });
        }
        if sources.len() > provider::MAX_REPLICAS as usize {
            return Err(Error::Unavailable);
        }
        if sources.is_empty() {
            if input.follow {
                return Err(Error::Unavailable);
            }
            return Ok(Box::pin(futures_util::stream::empty()));
        }
        sources.sort_by(|first, second| first.pod.cmp(&second.pod));
        let count = u32::try_from(sources.len()).map_err(|_| Error::Unavailable)?;
        let namespace = target.namespace.to_owned();
        let streams = sources
            .into_iter()
            .zip(0..)
            .filter_map(|(source, index)| {
                let tail = input.tail_lines / count + u32::from(index < input.tail_lines % count);
                (input.follow || tail != 0).then(|| {
                    pod_logs(
                        self.log_client.clone(),
                        self.client.clone(),
                        &namespace,
                        source,
                        tail,
                        input.follow,
                    )
                })
            })
            .collect::<Vec<_>>();
        tracing::debug!(
            project = target.project,
            app = target.resource,
            generation = input.generation,
            request_id = input.request_id,
            sources = count,
            follow = input.follow,
            "Kubernetes workload log request"
        );
        let marker = Api::namespaced(self.client.clone(), &namespace);
        let budget = if input.follow {
            provider::LOG_FOLLOW_TIMEOUT
        } else {
            provider::CALL_TIMEOUT
        };
        Ok(Box::pin(async_stream::try_stream! {
            let _lane = lane;
            let mut streams = select_all(streams);
            let period = Duration::from_secs(5);
            let mut check = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
            let deadline = tokio::time::sleep(budget);
            tokio::pin!(deadline);
            loop {
                let check_marker = tokio::select! {
                    biased;
                    () = &mut deadline => {
                        if input.follow {
                            break;
                        }
                        Some(Some(Err(Error::Unavailable)))
                    },
                    _ = check.tick(), if input.follow => None,
                    item = streams.next() => Some(item),
                };
                let Some(item) = check_marker else {
                    verify_project(&marker, &input.project).await?;
                    continue;
                };
                match item {
                    Some(record) => yield record?,
                    None => break,
                }
            }
        }))
    }
}

fn owner<'a>(
    metadata: &'a ObjectMeta,
    kind: &str,
) -> Result<&'a k8s_openapi::apimachinery::pkg::apis::meta::v1::OwnerReference, Error> {
    metadata
        .owner_references
        .as_ref()
        .and_then(|owners| {
            owners.iter().find(|reference| {
                reference.controller == Some(true)
                    && reference.kind == kind
                    && reference.api_version == "apps/v1"
            })
        })
        .ok_or(Error::Unavailable)
}

fn pod_logs(
    client: Client,
    metadata_client: Client,
    namespace: &str,
    source: LogSource,
    tail: u32,
    follow: bool,
) -> provider::LogStream {
    let identity = Api::<Pod>::namespaced(metadata_client, namespace);
    let pods = Api::<Pod>::namespaced(client, namespace);
    Box::pin(async_stream::try_stream! {
        let options = LogParams {
            container: Some(CONTAINER.into()),
            tail_lines: Some(i64::from(tail)),
            timestamps: true,
            follow,
            ..LogParams::default()
        };
        let mut logs = pods.log_stream(&source.pod, &options).await.map_err(unavailable)?;
        // The log subresource takes a Pod name. Verify the UID after opening the stream.
        if identity.get(&source.pod).await.map_err(unavailable)?.metadata.uid.as_ref() != Some(&source.uid) {
            Err(Error::Unavailable)?;
        }
        let hash = Sha256::digest(source.uid.as_bytes());
        let alias = format!("pod-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
            hash[0], hash[1], hash[2], hash[3], hash[4], hash[5], hash[6], hash[7]);
        let mut line = Vec::new();
        let mut truncated = false;
        loop {
            let input = logs.fill_buf().await.map_err(|_| Error::Unavailable)?;
            let end = input.iter().position(|byte| *byte == b'\n');
            let count = end.unwrap_or(input.len());
            let bytes = count.min(provider::LOG_MESSAGE_LIMIT + 41 - line.len());
            line.extend_from_slice(&input[..bytes]);
            truncated |= count > bytes;
            if input.is_empty() || end.is_some() {
                if !line.is_empty() {
                    let line = String::from_utf8_lossy(&line);
                    let (time, message) = line.split_once(' ').ok_or(Error::Unavailable)?;
                    if time.len() > 40 || !time.ends_with('Z') {
                        Err(Error::Unavailable)?;
                    }
                    yield RuntimeLogRecord {
                        source: alias.clone(),
                        timestamp: Some(time.into()),
                        channel: LogChannel::Combined.into(),
                        message: message[..message.floor_char_boundary(provider::LOG_MESSAGE_LIMIT)].into(),
                        truncated: truncated || message.len() > provider::LOG_MESSAGE_LIMIT,
                    };
                }
                if input.is_empty() {
                    break;
                }
                line.clear();
                truncated = false;
            }
            logs.consume_unpin(count + usize::from(end.is_some()));
        }
    })
}
