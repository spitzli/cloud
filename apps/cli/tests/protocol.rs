use std::{
    os::unix::fs::PermissionsExt,
    path::Path,
    sync::{Arc, Mutex},
};

use axum::{
    Router,
    extract::Request,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use tokio::{net::TcpListener, process::Command};

const METADATA: &str = "/.well-known/spitzli-api";

async fn spitzli(root: &Path, endpoint: &str, args: &[&str]) -> (bool, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_spitzli"))
        .env_clear()
        .env("HOME", root)
        .env("SPITZLI_ENDPOINT", endpoint)
        .env("SPITZLI_OPERATOR_ORIGIN", endpoint)
        .env("SPITZLI_OPERATOR_TOKEN_FILE", "token")
        .current_dir(root)
        .args(args)
        .output()
        .await
        .unwrap();
    (
        out.status.success(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

fn root() -> tempfile::TempDir {
    let temp = tempfile::tempdir().unwrap();
    let token = temp.path().join("token");
    std::fs::write(&token, "secret-token\n").unwrap();
    std::fs::set_permissions(&token, std::fs::Permissions::from_mode(0o600)).unwrap();
    temp
}

#[tokio::test]
async fn incompatible_servers_are_rejected_before_credentials_are_sent() {
    let temp = root();
    let document = |minimum: u32, current: u32| {
        format!(
            r#"{{"api":"spitzli.core","protocol":{{"minimum":{minimum},"current":{current}}},"future":true}}"#
        )
    };
    for (status, body, error) in [
        (StatusCode::OK, document(1000, 1001), "upgrade the CLI"),
        (StatusCode::OK, document(0, 0), "upgrade the server"),
        (StatusCode::NOT_FOUND, String::new(), "does not publish"),
        (StatusCode::SERVICE_UNAVAILABLE, String::new(), "HTTP 503"),
        (StatusCode::OK, "<html>".into(), "not a Spitzli Core API"),
    ] {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = requests.clone();
        let app = Router::new().fallback(move |request: Request| {
            let authenticated = request.headers().contains_key("authorization");
            seen.lock()
                .unwrap()
                .push((request.uri().path().to_owned(), authenticated));
            let response: Response = (status, body.clone()).into_response();
            async move { response }
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        for args in [
            &["--token-file", "token", "--project", "1", "apps", "list"][..],
            &["--token-file", "token", "iam", "tags", "1"],
            &[
                "--token-file",
                "token",
                "storage",
                "list",
                "--workspace",
                "1",
                "--area",
                "2",
            ],
            &["addon", "list"],
        ] {
            let (success, stderr) = spitzli(temp.path(), &endpoint, args).await;
            assert!(!success && stderr.contains(error), "{args:?}: {stderr}");
            assert_eq!(
                std::mem::take(&mut *requests.lock().unwrap()),
                [(METADATA.to_owned(), false)],
                "{args:?}"
            );
        }
        server.abort();
    }
}

#[tokio::test]
async fn local_commands_do_not_contact_the_server() {
    let temp = root();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    for args in [
        &["completions", "bash"][..],
        &["auth", "list"],
        &["auth", "logout"],
        &["--version"],
    ] {
        let (success, stderr) = spitzli(temp.path(), &endpoint, args).await;
        assert!(success, "{args:?}: {stderr}");
    }
    let contact =
        tokio::time::timeout(std::time::Duration::from_millis(100), listener.accept()).await;
    assert!(contact.is_err());
}
