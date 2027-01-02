use std::{fs, os::unix::fs::PermissionsExt};

use axum::{
    Json, Router,
    http::{HeaderMap, StatusCode},
    response::Redirect,
    routing::{get, post},
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, process::Command};

const OPERATION: &str = "0123456789abcdef0123456789abcdef";
const STEP_UP: &str = "x-spitzli-step-up";

async fn catalog(headers: HeaderMap) -> Json<Value> {
    assert_eq!(headers["authorization"], "Bearer operator-token");
    assert!(!headers.contains_key(STEP_UP));
    Json(json!({"items":[{
        "id":"42","plugin":"example.notes","version":"1.0.0","scope":{"kind":"installation"},
        "revision":4,"state":"active","callable":true,"grants":["notes.greet","notes.read"],
        "actions":[
            {"name":"greet","permission":"notes.greet","write":true,"inputSchema":{"required":["name"]}},
            {"name":"fetch","permission":"notes.read","write":false},
            {"name":"remove","permission":"notes.remove","write":true}
        ]
    }]}))
}

async fn invoke(headers: HeaderMap, Json(body): Json<Value>) -> Json<Value> {
    assert_eq!(headers["authorization"], "Bearer operator-token");
    assert!(!headers.contains_key(STEP_UP));
    assert_eq!(body["revision"], 4);
    if body["action"] == "greet" {
        assert_eq!(body["operationId"], OPERATION);
        assert_eq!(body["input"], json!({"name":"World"}));
    } else {
        assert_eq!(body["action"], "fetch");
        assert_eq!(body["operationId"].as_str().unwrap().len(), 32);
        assert_eq!(body["input"], json!({}));
    }
    Json(json!({"revision":4,"result":{"action":body["action"]}}))
}

async fn disable(headers: HeaderMap, Json(body): Json<Value>) -> Json<Value> {
    assert_eq!(headers["authorization"], "Bearer operator-token");
    assert_eq!(headers[STEP_UP], "elevation-token");
    assert_eq!(body, json!({"revision":4,"operationId":OPERATION}));
    Json(json!({"revision":5,"result":{}}))
}

async fn stripe(headers: HeaderMap) -> Json<Value> {
    assert_eq!(headers["authorization"], "Bearer stripe-token");
    assert!(!headers.contains_key(STEP_UP));
    Json(json!({"version":1,"environment":"test","actions":{
        "status":{},"checkout":{},"settings":{},"../../injected":{}
    }}))
}

async fn settings(headers: HeaderMap, Json(body): Json<Value>) -> StatusCode {
    assert_eq!(headers["authorization"], "Bearer stripe-token");
    assert!(!headers.contains_key(STEP_UP));
    assert_eq!(
        body,
        json!({"revision":1,"checkout_enabled":false,"portal_enabled":true})
    );
    StatusCode::NO_CONTENT
}

#[tokio::test]
async fn discover_and_invoke_addons_with_separate_credentials() {
    let app = Router::new()
        .route(
            "/.well-known/spitzli-api",
            get(|| async {
                Json(json!({"api":"spitzli.core","protocol":{"minimum":1,"current":1}}))
            }),
        )
        .route("/v1/operator/plugin-control/catalog", get(catalog))
        .route("/v1/operator/plugin-control/42/invoke", post(invoke))
        .route("/v1/operator/plugin-control/42/disable", post(disable))
        .route("/billing/describe", get(stripe))
        .route("/billing/settings", post(settings))
        .route(
            "/billing/status",
            get(|| async { Redirect::temporary("/billing/describe") }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    for file in ["operator", "stripe", "elevation"] {
        fs::write(root.join(file), format!("{file}-token\n")).unwrap();
        fs::set_permissions(root.join(file), fs::Permissions::from_mode(0o600)).unwrap();
    }
    fs::write(root.join("greet.json"), r#"{"name":"World"}"#).unwrap();
    fs::write(
        root.join("settings.json"),
        include_str!("../../../examples/stripe-cli/settings.json"),
    )
    .unwrap();
    let cli = || {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_spitzli"));
        cmd.env_clear()
            .current_dir(root)
            .env("SPITZLI_OPERATOR_ORIGIN", &endpoint)
            .env("SPITZLI_OPERATOR_TOKEN_FILE", "operator")
            .env("SPITZLI_OPERATOR_STEP_UP_FILE", "elevation")
            .env("SPITZLI_STRIPE_ORIGIN", &endpoint)
            .env("SPITZLI_STRIPE_OPERATOR_TOKEN_FILE", "stripe")
            .args(["--output", "json", "addon"]);
        cmd
    };
    let write = ["--confirm", "--operation-id", OPERATION, "--revision", "4"];
    for (args, pointer, expected) in [
        (vec!["list"], "/items/0/plugin", json!("example.notes")),
        (
            vec!["describe", "42"],
            "/actions/0/inputSchema/required/0",
            json!("name"),
        ),
        (vec!["run", "42", "fetch"], "/result/action", json!("fetch")),
        (
            [&["run", "42", "greet", "--input", "greet.json"][..], &write].concat(),
            "/result/action",
            json!("greet"),
        ),
        (
            [&["manage", "42", "disable"][..], &write].concat(),
            "/revision",
            json!(5),
        ),
        (
            vec!["stripe"],
            "/actions",
            json!({"settings":{},"status":{}}),
        ),
        (
            vec![
                "stripe",
                "settings",
                "--input",
                "settings.json",
                "--confirm",
            ],
            "/ok",
            json!(true),
        ),
    ] {
        let out = cli().args(&args).output().await.unwrap();
        assert!(
            out.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let result: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(result.pointer(pointer), Some(&expected));
    }
    for (args, error) in [
        (vec!["run", "42", "greet"], "writes require"),
        (
            vec!["run", "42", "fetch", "--revision", "3"],
            "revision changed",
        ),
        (vec!["run", "42", "remove"], "not granted"),
        (vec!["run", "42", "missing"], "unknown action"),
        (vec!["stripe", "checkout"], "unavailable"),
        (
            vec!["stripe", "settings", "--input", "settings.json"],
            "require --confirm",
        ),
        (vec!["stripe", "status"], "HTTP 307"),
    ] {
        let out = cli().args(&args).output().await.unwrap();
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            !out.status.success() && stderr.contains(error),
            "{args:?}: {stderr}"
        );
        assert!(!stderr.contains("-token"));
    }
    let out = cli()
        .env("SPITZLI_STRIPE_ORIGIN", "https://example.com")
        .arg("stripe")
        .output()
        .await
        .unwrap();
    assert!(String::from_utf8_lossy(&out.stderr).contains("loopback"));
    let out = cli()
        .env_remove("SPITZLI_OPERATOR_STEP_UP_FILE")
        .args(["manage", "42", "disable"])
        .args(write)
        .output()
        .await
        .unwrap();
    assert!(String::from_utf8_lossy(&out.stderr).contains("SPITZLI_OPERATOR_STEP_UP_FILE"));
    std::os::unix::fs::symlink("operator", root.join("link")).unwrap();
    let out = cli()
        .env("SPITZLI_OPERATOR_TOKEN_FILE", "link")
        .arg("list")
        .output()
        .await
        .unwrap();
    assert!(!out.status.success());
    fs::set_permissions(root.join("operator"), fs::Permissions::from_mode(0o644)).unwrap();
    assert!(!cli().arg("list").output().await.unwrap().status.success());
    server.abort();
}
