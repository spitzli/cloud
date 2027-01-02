use std::{
    os::unix::fs::PermissionsExt,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::Query,
    http::{HeaderMap, StatusCode},
    routing::get,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{net::TcpListener, process::Command};

const ID: &str = "0123456789abcdef0123456789abcdef";
const COLLECTION: &str = "/v1/account/workspaces/1/file-areas/2/files";
const DATA: &[u8] = b"storage integration";

async fn call(root: &Path, endpoint: &str, action: &str, args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_spitzli"))
        .env_clear()
        .current_dir(root)
        .args([
            "--token-file",
            "token",
            "--endpoint",
            endpoint,
            "--output",
            "json",
            "storage",
            action,
            "--workspace",
            "1",
            "--area",
            "2",
        ])
        .args(args)
        .output()
        .await
        .unwrap()
}

#[tokio::test]
async fn account_file_commands_stream_and_verify_data() {
    let count = Arc::new(AtomicUsize::new(0));
    let sha = format!("{:x}", Sha256::digest(DATA));
    let metadata =
        json!({"name":"test +%.txt","sizeBytes":DATA.len().to_string(),"id":ID,"sha256":sha});
    let object = format!("{COLLECTION}/{ID}");
    let listing = metadata.clone();
    let receipt = metadata.clone();
    let reads = count.clone();
    let app=Router::new()
        .route(
            "/.well-known/spitzli-api",
            get(|| async {
                Json(json!({"api":"spitzli.core","protocol":{"minimum":1,"current":1}}))
            }),
        )
        .route(COLLECTION,get(move|headers: HeaderMap, Query(query): Query<std::collections::BTreeMap<String,String>>| async move {
            assert_eq!(headers["authorization"],"Bearer account-access-token");
            assert_eq!(query.get("after").unwrap(),ID);
            Json(json!({"items":[listing],"nextCursor":ID}))
        }).post(move|headers: HeaderMap,bytes: Bytes| async move {
            assert_eq!(headers["authorization"],"Bearer account-access-token");
            assert_eq!(headers["idempotency-key"],"upload-key");
            assert_eq!(headers["x-spitzli-file-name"],"test%20%2B%25.txt");
            assert_eq!(headers["x-spitzli-content-sha256"],sha);
            assert_eq!(headers["x-spitzli-file-size"],DATA.len().to_string());
            assert_eq!(bytes.as_ref(),DATA);
            (StatusCode::CREATED,Json(receipt))
        }))
        .route(&object,get(move|| async move {Json(metadata)}).delete(|| async {StatusCode::ACCEPTED}))
        .route(&format!("{object}/content"),get(move|| {let attempt=reads.fetch_add(1,Ordering::SeqCst);
            async move {if attempt==2 {b"tampered contents!".as_slice()} else {DATA}}}));
    let redirect_id = "ffffffffffffffffffffffffffffffff";
    let app = app.route(
        &format!("{COLLECTION}/{redirect_id}"),
        get(|| async { axum::response::Redirect::temporary("/unexpected") }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    std::fs::write(root.join("token"), "account-access-token\n").unwrap();
    std::fs::set_permissions(root.join("token"), std::fs::Permissions::from_mode(0o600)).unwrap();
    std::fs::write(root.join("input"), DATA).unwrap();
    for (action, args) in [
        ("list", vec!["--after", ID]),
        ("get", vec![ID]),
        (
            "upload",
            vec![
                "input",
                "--name",
                "test +%.txt",
                "--idempotency-key",
                "upload-key",
            ],
        ),
        ("download", vec![ID, "downloaded"]),
        ("delete", vec![ID]),
    ] {
        let out = call(root, &endpoint, action, &args).await;
        assert!(
            out.status.success(),
            "{action}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let result: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(
            if action == "list" {
                &result["items"][0]["id"]
            } else {
                &result["id"]
            },
            ID
        );
    }
    assert_eq!(std::fs::read(root.join("downloaded")).unwrap(), DATA);
    std::fs::write(root.join("downloaded"), "preserve").unwrap();
    assert!(
        !call(root, &endpoint, "download", &[ID, "downloaded"])
            .await
            .status
            .success()
    );
    assert_eq!(std::fs::read(root.join("downloaded")).unwrap(), b"preserve");
    assert!(
        !call(root, &endpoint, "download", &[ID, "corrupt"])
            .await
            .status
            .success()
    );
    assert!(!root.join("corrupt").exists());
    let redirect = call(root, &endpoint, "get", &[redirect_id]).await;
    assert!(!redirect.status.success());
    assert!(String::from_utf8_lossy(&redirect.stderr).contains("HTTP 307"));
    server.abort();
}
