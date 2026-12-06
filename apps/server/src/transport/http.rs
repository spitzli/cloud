use std::collections::BTreeMap;

use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Path, Query, State},
    http::{HeaderValue, Method as HttpMethod, Request, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{MethodFilter, on},
};
use serde_json::{Value, json};
use wire::{BINDINGS, Binding, Method, cloud::FailureCode};

use crate::{
    application::api::Api,
    domain::{Error, Result},
    identity::Identity,
};

#[derive(Clone)]
struct Rest {
    api: Api,
    identity: Identity,
}

pub fn router(api: Api, identity: Identity) -> anyhow::Result<Router> {
    let mut router = Router::new();
    for binding in BINDINGS {
        let verb = HttpMethod::from_bytes(binding.http.as_bytes())?;
        let filter = MethodFilter::try_from(verb)?;
        router = router.route(
            binding.path,
            on(filter, move |State(rest), path, query, request| {
                invoke(rest, binding, path, query, request)
            }),
        );
    }
    Ok(router.with_state(Rest { api, identity }))
}

async fn invoke(
    rest: Rest,
    binding: &'static Binding,
    Path(path): Path<BTreeMap<String, String>>,
    Query(query): Query<BTreeMap<String, String>>,
    request: Request<Body>,
) -> Result<Response> {
    let (parts, body) = request.into_parts();
    let actor = rest.identity.header(&parts.headers, false).await?;
    let key = parts
        .headers
        .get("idempotency-key")
        .and_then(|key| key.to_str().ok());
    let mut input = if matches!(binding.method, Method::CreateApp | Method::UpdateApp) {
        let media = parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok());
        if media.and_then(|value| value.split(';').next()) != Some("application/json") {
            return Err(Error::invalid("contentType"));
        }
        let bytes = to_bytes(body, 16_384)
            .await
            .map_err(|_| Error::invalid("body"))?;
        serde_json::from_slice::<serde_json::Map<String, Value>>(&bytes)
            .map_err(|_| Error::invalid("body"))?
    } else {
        serde_json::Map::new()
    };

    let project = path
        .get("project")
        .cloned()
        .ok_or_else(|| Error::invalid("project"))?;
    for (field, value) in path {
        if input.insert(field, json!({"value": value})).is_some() {
            return Err(Error::invalid("pathIdentity"));
        }
    }
    if matches!(binding.method, Method::UpdateApp | Method::DeleteApp) {
        let value = parts
            .headers
            .get(header::IF_MATCH)
            .and_then(|header| header.to_str().ok())
            .and_then(|header| header.strip_prefix('"'))
            .and_then(|header| header.strip_suffix('"'))
            .and_then(|value| value.parse::<u32>().ok())
            .ok_or_else(|| Error::invalid("ifMatch"))?;
        if input.contains_key("expected_generation")
            || input
                .insert("expectedGeneration".into(), json!(value))
                .is_some()
        {
            return Err(Error::invalid("expectedGeneration"));
        }
    }
    for (field, value) in query {
        if binding.method != Method::ListEvents || field != "after" {
            return Err(Error::invalid("query"));
        }
        let after = value.parse::<u32>().map_err(|_| Error::invalid("after"))?;
        input.insert(field, json!(after));
    }
    let output = rest
        .api
        .json(&actor, binding.method, key, Value::Object(input))
        .await?;
    let mut response = if binding.key {
        let operation = output
            .pointer("/operation/value")
            .and_then(Value::as_str)
            .ok_or(FailureCode::Unavailable)?;
        let location =
            HeaderValue::from_str(&format!("/v1/projects/{project}/operations/{operation}"))
                .map_err(|_| FailureCode::Unavailable)?;
        let mut response = (StatusCode::ACCEPTED, Json(output)).into_response();
        response.headers_mut().insert(header::LOCATION, location);
        response
    } else {
        let etag = output.get("generation").and_then(Value::as_u64);
        let mut response = Json(output).into_response();
        if let Some(value) = etag {
            let value = HeaderValue::from_str(&format!("\"{value}\""))
                .map_err(|_| FailureCode::Unavailable)?;
            response.headers_mut().insert(header::ETAG, value);
        }
        response
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        use FailureCode::*;
        let status = match self.code {
            Unauthenticated => StatusCode::UNAUTHORIZED,
            Forbidden => StatusCode::FORBIDDEN,
            InvalidInput | CursorInvalid => StatusCode::BAD_REQUEST,
            NotFound => StatusCode::NOT_FOUND,
            QuotaExhausted | IdempotencyConflict | Busy | ProviderFailed | OutcomeUnknown => {
                StatusCode::CONFLICT
            }
            StaleGeneration => StatusCode::PRECONDITION_FAILED,
            Unavailable | OfferingUnavailable | Unspecified => StatusCode::SERVICE_UNAVAILABLE,
        };
        let mut response = (
            status,
            Json(json!({
                "type": "about:blank",
                "title": status.canonical_reason().unwrap_or("Request failed"),
                "status": status.as_u16(),
                "failure": self.wire()
            })),
        )
            .into_response();
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/problem+json"),
        );
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if status == StatusCode::UNAUTHORIZED {
            response
                .headers_mut()
                .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        }
        response
    }
}
