use std::{sync::Arc, time::Duration};

use provider::{CALL_TIMEOUT, Provider};
use wire::{
    cloud::{FailureCode, OperationState, ResourceState},
    private::{Allocation, AllocationState, Observation, ResourceRef},
};

use crate::{
    domain::Result,
    storage::{Job, JobCompletion, JobStore, ResourceCompletion},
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
    let outcome = deliver(&job, provider).await;
    let completion = complete(&job, outcome);
    store.finish(job, completion).await?;
    Ok(true)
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
        resource: job.app.to_string(),
        operation: job.operation.to_string(),
        generation: job.generation,
        image: job.image.clone(),
        replicas: job.replicas,
    };
    if job.attempt > 1 || job.provider_started || job.reconciling {
        let reference = ResourceRef {
            resource: input.resource.clone(),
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
        let prior_generation = observation.state == i32::from(AllocationState::Ready)
            && (1..job.generation).contains(&observation.generation)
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

pub async fn run(store: Arc<dyn JobStore>, instance: String, provider: Box<dyn Provider>) {
    let mut delay = Duration::from_millis(40);
    loop {
        match step(&*store, &instance, &*provider).await {
            Ok(true) => {
                delay = Duration::from_millis(40);
                continue;
            }
            Ok(false) => {}
            Err(error) => tracing::warn!(code = %error, "worker step failed"),
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_millis(800));
    }
}

#[cfg(all(test, feature = "fixture"))]
mod tests;
