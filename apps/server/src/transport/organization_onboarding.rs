use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    routing::{get, post},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use wire::cloud::FailureCode;

use super::{accounts::request_id, http::HttpResult};
use crate::{
    identity::Identity,
    storage::{
        AccountStore,
        organizations::{OnboardedOrganization, OrganizationOnboarding},
    },
};

pub struct OnboardingSecret([u8; 32]);

impl OnboardingSecret {
    pub fn from_secret(secret: &str) -> anyhow::Result<Self> {
        anyhow::ensure!(
            Self::valid(secret),
            "onboarding credential requires 64 lowercase hex characters"
        );
        Ok(Self(Sha256::digest(secret.as_bytes()).into()))
    }

    fn valid(secret: &str) -> bool {
        secret.len() == 64
            && secret
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }

    fn matches(&self, headers: &HeaderMap) -> bool {
        let mut values = headers.get_all("x-spitzli-onboarding-token").into_iter();
        values
            .next()
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| {
                values.next().is_none()
                    && Self::valid(value)
                    && bool::from(self.0.ct_eq(&Sha256::digest(value.as_bytes())))
            })
    }
}

struct Onboarding {
    store: Arc<dyn AccountStore>,
    identity: Identity,
    secret: OnboardingSecret,
    saas_plan: Option<String>,
}

pub fn router(
    store: Arc<dyn AccountStore>,
    identity: Identity,
    secret: OnboardingSecret,
    saas_plan: Option<String>,
) -> Router {
    Router::new()
        .route("/internal/v1/organization-onboarding", post(onboard))
        .layer(DefaultBodyLimit::max(4096))
        .with_state(Arc::new(Onboarding {
            store,
            identity,
            secret,
            saas_plan,
        }))
}

/// Customer side of an operator invitation, in organization-only mode. The
/// invitation is selected by the verified token's issuer and subject only.
pub fn customer_router(
    store: Arc<dyn AccountStore>,
    identity: Identity,
    saas_plan: Option<String>,
) -> Router {
    Router::new()
        .route("/v1/account/customer-setup", get(customer_setup))
        .route("/v1/account/customer-setup/join", post(join))
        .route("/v1/account/customer-setup/start", post(start))
        .layer(DefaultBodyLimit::max(4096))
        .with_state(Arc::new(Customer {
            store,
            identity,
            saas_plan,
        }))
}

struct Customer {
    store: Arc<dyn AccountStore>,
    identity: Identity,
    saas_plan: Option<String>,
}

async fn customer_setup(
    State(state): State<Arc<Customer>>,
    headers: HeaderMap,
) -> HttpResult<Response> {
    let actor = state.identity.account(&headers).await?;
    Ok(super::organizations::read_response(
        state.store.customer_setup(&actor).await?,
    ))
}

async fn join(State(state): State<Arc<Customer>>, headers: HeaderMap) -> HttpResult<Response> {
    let actor = state.identity.account(&headers).await?;
    let request_id = request_id()?;
    let setup = state
        .store
        .join_customer_invitation(&actor, &request_id)
        .await?;
    Ok(super::organizations::write_response(
        StatusCode::OK,
        request_id,
        Json(setup),
    ))
}

async fn start(State(state): State<Arc<Customer>>, headers: HeaderMap) -> HttpResult<Response> {
    let actor = state.identity.account(&headers).await?;
    let request_id = request_id()?;
    let setup = state
        .store
        .start_customer_setup(&actor, state.saas_plan.as_deref(), &request_id)
        .await?;
    Ok(super::organizations::write_response(
        StatusCode::OK,
        request_id,
        Json(setup),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Input {
    operation_key: String,
    name: String,
    slug: String,
    workspace: String,
    project: String,
}

async fn onboard(
    State(state): State<Arc<Onboarding>>,
    headers: HeaderMap,
    Json(input): Json<Input>,
) -> HttpResult<([(&'static str, String); 2], Json<OnboardedOrganization>)> {
    if !state.secret.matches(&headers) {
        return Err(crate::domain::Error::from(FailureCode::NotFound).into());
    }
    let actor = state.identity.onboarding_account(&headers).await?;
    let request_id = request_id()?;
    let receipt = state
        .store
        .onboard_organization(
            &actor,
            OrganizationOnboarding {
                saas_plan: state.saas_plan.as_deref(),
                key: &input.operation_key,
                name: &input.name,
                slug: &input.slug,
                workspace: &input.workspace,
                project: &input.project,
            },
            &request_id,
        )
        .await?;
    Ok((
        [
            ("cache-control", "no-store".into()),
            ("x-request-id", request_id),
        ],
        Json(receipt),
    ))
}
