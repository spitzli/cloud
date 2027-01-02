//! Public API protocol metadata, read by the CLI before it sends credentials.
//!
//! The numbers describe wire behavior and are independent of product versions.
//! See "API protocol" in `docs/development.md` before changing them.

use axum::{Json, Router, http::header, response::IntoResponse, routing::get};
use serde_json::json;

pub const PATH: &str = "/.well-known/spitzli-api";
/// Oldest client protocol this server still serves.
const MINIMUM: u32 = 1;
/// Newest client protocol this server serves.
const CURRENT: u32 = 1;

pub fn router() -> Router {
    Router::new().route(PATH, get(metadata))
}

async fn metadata() -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "api": "spitzli.core",
            "protocol": { "minimum": MINIMUM, "current": CURRENT },
        })),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, extract::Request, http::StatusCode};
    use tower::ServiceExt as _;

    #[tokio::test]
    async fn metadata_is_public_and_has_no_product_version() {
        let response = router()
            .oneshot(Request::get(PATH).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
            json!({"api": "spitzli.core", "protocol": {"minimum": 1, "current": 1}})
        );
    }
}
