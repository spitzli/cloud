use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use axum::{
    Router,
    extract::{Query, State, rejection::QueryRejection},
    http::{HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Redirect, Response},
    routing::get,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Deserialize;
use sha2::{Digest as _, Sha256};
use subtle::ConstantTimeEq as _;
use tokio::sync::{Notify, mpsc, watch};

const HELP_URL: &str = "https://docs.spitzli.cloud/developers/local-development";
const STYLES: &str = include_str!("../assets/callback.css");
const LOGO: &[u8] = include_bytes!("../../login/brand/public/spitzli/favicon.svg");

pub struct CallbackFlow {
    pub router: Router,
    pub codes: mpsc::Receiver<Option<String>>,
    result: watch::Sender<Option<bool>>,
    displayed: Arc<Notify>,
}

impl CallbackFlow {
    pub fn new(state: String, open_guide: bool) -> Self {
        let (sender, codes) = mpsc::channel(1);
        let (result, outcome) = watch::channel(None);
        let displayed = Arc::new(Notify::new());
        let router = Router::new()
            .route("/callback", get(callback))
            .route("/complete", get(complete))
            .with_state(CallbackState {
                state,
                sender,
                accepted: Arc::new(AtomicBool::new(false)),
                outcome,
                displayed: displayed.clone(),
                open_guide,
            })
            .layer(middleware::from_fn(security_headers));
        Self {
            router,
            codes,
            result,
            displayed,
        }
    }

    pub async fn finish(&self, success: bool) {
        self.result.send_replace(Some(success));
        // A browser normally follows the clean redirect immediately. A
        // disconnected browser must not hold up the CLI indefinitely.
        let _ = tokio::time::timeout(Duration::from_secs(3), self.displayed.notified()).await;
    }
}

#[derive(Clone)]
struct CallbackState {
    state: String,
    sender: mpsc::Sender<Option<String>>,
    accepted: Arc<AtomicBool>,
    outcome: watch::Receiver<Option<bool>>,
    displayed: Arc<Notify>,
    open_guide: bool,
}

#[derive(Deserialize)]
struct Callback {
    state: String,
    code: Option<String>,
    error: Option<String>,
}

async fn callback(
    State(mut context): State<CallbackState>,
    query: Result<Query<Callback>, QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return page(StatusCode::BAD_REQUEST, false);
    };
    if !bool::from(context.state.as_bytes().ct_eq(query.state.as_bytes())) {
        return page(StatusCode::BAD_REQUEST, false);
    }
    if context.accepted.swap(true, Ordering::AcqRel) {
        return page(StatusCode::BAD_REQUEST, false);
    }
    let code = match (query.error, query.code) {
        (None, Some(code)) if (1..=4096).contains(&code.len()) => Some(code),
        _ => None,
    };
    if context.sender.try_send(code).is_err() {
        return page(StatusCode::BAD_REQUEST, false);
    }
    let result = tokio::time::timeout(
        Duration::from_secs(25),
        context.outcome.wait_for(Option::is_some),
    )
    .await;
    if matches!(result, Ok(Ok(_))) {
        // This transition removes code and state before any final page or link.
        Redirect::to("/complete").into_response()
    } else {
        page(StatusCode::GATEWAY_TIMEOUT, false)
    }
}

async fn complete(State(context): State<CallbackState>) -> Response {
    let Some(success) = *context.outcome.borrow() else {
        return page(StatusCode::CONFLICT, false);
    };
    let response = if success && context.open_guide {
        Redirect::to(HELP_URL).into_response()
    } else {
        let status = if success {
            StatusCode::OK
        } else {
            StatusCode::BAD_REQUEST
        };
        page(status, success)
    };
    context.displayed.notify_one();
    response
}

async fn security_headers(request: axum::extract::Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let digest = STANDARD.encode(Sha256::digest(STYLES.as_bytes()));
    let policy = format!(
        "default-src 'none'; style-src 'sha256-{digest}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    );
    let headers = response.headers_mut();
    headers.insert(
        axum::http::header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_str(&policy).expect("static CSP with a base64 digest"),
    );
    headers.insert(
        axum::http::header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        axum::http::header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    headers.insert(
        axum::http::header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

fn page(status: StatusCode, success: bool) -> Response {
    let (result, symbol, heading, body, command) = if success {
        (
            "ok",
            "✓",
            "You're signed in.",
            "Return to your terminal to continue with the Spitzli CLI. You can close this tab.",
            "spitzli auth list",
        )
    } else {
        (
            "error",
            "!",
            "Sign-in didn’t complete.",
            "Return to your terminal for details, then start a new login.",
            "spitzli login",
        )
    };
    let logo = STANDARD.encode(LOGO);
    // All interpolated values are compile-time assets or fixed copy.
    (status, Html(format!(r#"<!doctype html>
<html lang="en" data-status="{result}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{heading} · Spitzli CLI</title>
  <link rel="icon" href="data:image/svg+xml;base64,{logo}">
  <style>{STYLES}</style>
</head>
<body>
  <main>
    <header><img src="data:image/svg+xml;base64,{logo}" width="28" height="28" alt="">Spitzli CLI</header>
    <section>
      <span class="status" aria-hidden="true">{symbol}</span>
      <h1>{heading}</h1>
      <p>{body}</p>
      <div class="command"><span aria-hidden="true">$</span><code>{command}</code></div>
    </section>
    <footer><a href="{HELP_URL}" rel="noreferrer">Read the CLI guide</a></footer>
  </main>
</body>
</html>"#))).into_response()
}
