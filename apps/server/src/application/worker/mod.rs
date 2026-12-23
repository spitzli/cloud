use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use provider::{CALL_TIMEOUT, Provider};
use tokio::{sync::watch, task::JoinSet};
use tracing::Instrument as _;
use wire::{
    cloud::{FailureCode, OperationState, ResourceState},
    hosting::{Allocation, AllocationState, Observation, ResourceRef},
};

use crate::{
    domain::Result,
    storage::{Job, JobCompletion, JobStore, ResourceCompletion},
    telemetry,
};

const MAX_ATTEMPTS: i32 = 4;
// A retry can perform an observation and a mutation within the same lease.
const LEASE: Duration = Duration::from_secs(2 * CALL_TIMEOUT.as_secs() + 3);
const RECONCILE_SECONDS: u64 = 15;

enum Outcome {
    Observed(String),
    Progressing,
    Retry,
    Rejected,
    Unknown,
}

pub async fn step(store: &dyn JobStore, instance: &str, provider: &dyn Provider) -> Result<bool> {
    let Some(job) = store.claim(instance, LEASE).await? else {
        return Ok(false);
    };
    let span = tracing::info_span!(target: "spitzli.telemetry", "deploy.provisioning.worker");
    telemetry::link_parent(&span, job.traceparent.as_deref());
    let trace_id = telemetry::trace_id(&span).unwrap_or_default();
    async {
        let started = Instant::now();
        let outcome = deliver(&job, provider)
            .instrument(tracing::info_span!(target: "spitzli.telemetry", "deploy.provider.call"))
            .await;
        tracing::debug!(
            operation_id = job.operation,
            attempt = job.attempt,
            %trace_id,
            elapsed_us = started.elapsed().as_micros() as u64,
            "provisioning provider call finished"
        );
        let completion = complete(&job, outcome);
        store
            .finish(job, completion)
            .instrument(tracing::info_span!(target: "spitzli.telemetry", "deploy.queue.complete"))
            .await?;
        Ok(true)
    }
    .instrument(span)
    .await
}

fn complete(job: &Job, outcome: Outcome) -> JobCompletion {
    let provider_started = job.provider_started || matches!(outcome, Outcome::Progressing);
    let (state, failure, resource) = match outcome {
        Outcome::Observed(reference) => (
            OperationState::Succeeded,
            None,
            Some(ResourceCompletion {
                state: if job.delete {
                    ResourceState::Deleted
                } else {
                    ResourceState::Ready
                },
                external_ref: Some(reference),
            }),
        ),
        Outcome::Progressing if !job.reconciling => (OperationState::Pending, None, None),
        Outcome::Retry if !job.reconciling && job.attempt < MAX_ATTEMPTS => {
            (OperationState::Pending, None, None)
        }
        Outcome::Rejected => (
            OperationState::Failed,
            Some(FailureCode::ProviderFailed),
            Some(ResourceCompletion {
                state: ResourceState::Failed,
                external_ref: None,
            }),
        ),
        Outcome::Progressing | Outcome::Retry | Outcome::Unknown => (
            OperationState::OutcomeUnknown,
            Some(FailureCode::OutcomeUnknown),
            Some(ResourceCompletion {
                state: ResourceState::OutcomeUnknown,
                external_ref: None,
            }),
        ),
    };
    let retry_after = match state {
        OperationState::OutcomeUnknown => RECONCILE_SECONDS,
        OperationState::Pending if provider_started => 1,
        _ => u64::try_from(job.attempt).unwrap_or_default(),
    };
    JobCompletion {
        state,
        failure,
        resource,
        provider_started,
        retry_after: Duration::from_secs(retry_after),
    }
}

async fn deliver(job: &Job, provider: &dyn Provider) -> Outcome {
    let input = Allocation {
        project: job.project.to_string(),
        resource: job.app.to_string(),
        operation: job.operation.to_string(),
        generation: job.generation,
        image: job.image.clone(),
        replicas: job.replicas,
        http: job.http.clone(),
    };
    if job.attempt > 1 || job.provider_started || job.reconciling {
        let reference = ResourceRef {
            project: input.project.clone(),
            resource: input.resource.clone(),
            expected_generation: Some(job.generation),
        };
        let Ok(Ok(observation)) =
            tokio::time::timeout(CALL_TIMEOUT, provider.observe(reference)).await
        else {
            return Outcome::Retry;
        };
        if let Some(outcome) = classify(job, &observation) {
            return outcome;
        }

        let absent = observation.state == i32::from(AllocationState::Absent)
            && observation.generation == 0
            && observation.external_ref.is_none();
        let prior_generation = matches!(
            AllocationState::try_from(observation.state),
            Ok(AllocationState::Ready | AllocationState::Rejected)
        ) && (1..job.generation).contains(&observation.generation)
            && valid_reference(&observation).is_some();
        if !absent && !prior_generation {
            return Outcome::Unknown;
        }
        if job.provider_started || job.reconciling || job.attempt > MAX_ATTEMPTS {
            return Outcome::Retry;
        }
        // Providers fence by generation and deduplicate the same durable operation.
    }

    let invocation = if job.delete {
        provider.delete(input)
    } else {
        provider.ensure(input)
    };
    match tokio::time::timeout(CALL_TIMEOUT, invocation).await {
        Ok(Ok(observation)) => classify(job, &observation).unwrap_or(Outcome::Unknown),
        Ok(Err(provider::Error::Invalid)) if job.attempt == 1 => Outcome::Rejected,
        _ => Outcome::Retry,
    }
}

fn classify(job: &Job, observation: &Observation) -> Option<Outcome> {
    let expected = if job.delete {
        AllocationState::Deleted
    } else {
        AllocationState::Ready
    };
    if observation.generation != job.generation {
        return None;
    }
    if observation
        .operation
        .as_deref()
        .is_some_and(|id| wire::id::parse(id) != Some(job.operation))
    {
        return Some(Outcome::Unknown);
    }
    match AllocationState::try_from(observation.state).ok()? {
        state if state == expected => {
            valid_reference(observation).map(|reference| Outcome::Observed(reference.to_owned()))
        }
        AllocationState::Progressing => Some(Outcome::Progressing),
        AllocationState::Rejected => Some(Outcome::Rejected),
        _ => None,
    }
}

fn valid_reference(observation: &Observation) -> Option<&str> {
    observation
        .external_ref
        .as_deref()
        .filter(|value| !value.is_empty() && value.len() <= 256)
}

pub async fn run(
    store: Arc<dyn JobStore>,
    instance: String,
    provider: Arc<dyn Provider>,
    concurrency: usize,
    shutdown: impl Future<Output = std::io::Result<()>>,
) -> anyhow::Result<()> {
    let (stop, receiver) = watch::channel(());
    let mut lanes = JoinSet::new();
    for lane in 1..=concurrency {
        let span = tracing::info_span!("provisioning_worker", provider_instance = %instance, lane);
        lanes.spawn(
            run_lane(
                store.clone(),
                instance.clone(),
                provider.clone(),
                receiver.clone(),
            )
            .instrument(span),
        );
    }
    tracing::info!(provider_instance = %instance, concurrency, "provisioning worker started");
    let result = tokio::select! {
        result = shutdown => result.map_err(anyhow::Error::from),
        lane = lanes.join_next() => match lane {
            Some(Err(error)) => Err(error.into()),
            _ => Err(anyhow::anyhow!("provisioning worker lane exited unexpectedly")),
        }
    };

    // Let claimed operations finish before stopping. After the deadline their leases can recover.
    drop(stop);
    tracing::info!(provider_instance = %instance, "draining provisioning worker");
    let drained = tokio::time::timeout(LEASE, async {
        let mut outcome = result;
        while let Some(joined) = lanes.join_next().await {
            outcome = outcome.and_then(|_| joined.map_err(anyhow::Error::from));
        }
        outcome
    })
    .await;
    match drained {
        Ok(outcome) => outcome?,
        Err(_) => anyhow::bail!("provisioning worker drain deadline exceeded"),
    }
    tracing::info!(provider_instance = %instance, "provisioning worker stopped");
    Ok(())
}

async fn run_lane(
    store: Arc<dyn JobStore>,
    instance: String,
    provider: Arc<dyn Provider>,
    mut stop: watch::Receiver<()>,
) {
    let mut delay = Duration::from_millis(40);
    while stop.has_changed().is_ok() {
        match step(&*store, &instance, &*provider).await {
            Ok(true) => {
                delay = Duration::from_millis(40);
                continue;
            }
            Ok(false) => {}
            Err(error) => tracing::warn!(code = %error, "worker step failed"),
        }
        if tokio::time::timeout(delay, stop.changed()).await.is_ok() {
            break;
        }
        delay = (delay * 2).min(Duration::from_millis(800));
    }
}

#[cfg(all(test, feature = "fixture"))]
mod tests;
