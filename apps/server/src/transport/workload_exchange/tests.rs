use spitzli_postgres::PostgresStore;
use std::{
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode, jwk::JwkSet};
use serde_json::{Value, json};
use tower::ServiceExt as _;

use super::*;
use crate::{
    application::api::Api, cache::MemoryJwksCache, identity::Identity,
    storage::workload_identity::GITHUB_ISSUER,
};

struct TestGithub {
    encoding_key: EncodingKey,
    keys: Arc<JwkSet>,
}

impl TestGithub {
    fn new() -> anyhow::Result<Self> {
        let temp = tempfile::tempdir()?;
        let key = temp.path().join("github.pem");
        assert!(
            Command::new("openssl")
                .arg("genrsa")
                .arg("-out")
                .arg(&key)
                .arg("2048")
                .status()?
                .success()
        );
        let modulus = Command::new("openssl")
            .args(["rsa", "-modulus", "-noout", "-in"])
            .arg(&key)
            .output()?;
        assert!(modulus.status.success());
        let raw = String::from_utf8(modulus.stdout)?;
        let modulus = hex::decode(raw.trim().strip_prefix("Modulus=").expect("PEM modulus"))?;
        let keys = serde_json::from_value(json!({
            "keys": [{
                "kty":"RSA","kid":"fixture-key","alg":"RS256","use":"sig",
                "n":URL_SAFE_NO_PAD.encode(modulus),"e":"AQAB"
            }]
        }))?;
        Ok(Self {
            encoding_key: EncodingKey::from_rsa_pem(&std::fs::read(key)?)?,
            keys: Arc::new(keys),
        })
    }

    fn sign(&self, claims: &Value) -> anyhow::Result<String> {
        let mut header = Header::new(Algorithm::RS256);
        header.kid = Some("fixture-key".into());
        Ok(encode(&header, claims, &self.encoding_key)?)
    }
}

fn claims(audience: &str, jti: &str) -> Value {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    json!({
        "iss":GITHUB_ISSUER,
        "aud":audience,
        "iat":now,
        "nbf":now,
        "exp":now+300,
        "jti":jti,
        "sub":"repo:spitzli/test:ref:refs/heads/main",
        "repository_id":"4567",
        "repository_owner_id":"1234",
    })
}

#[tokio::test]
async fn github_signature_issuer_audience_and_age_are_verified() -> anyhow::Result<()> {
    let signer = TestGithub::new()?;
    let verifier = github::Verifier::with_test_keys(signer.keys.clone()).await?;
    let expected = "urn:spitzli:workload:test";
    let valid = claims(expected, "valid-test");
    let assertion = signer.sign(&valid)?;
    let kid = github::key_id(&assertion)?;
    assert_eq!(
        verifier
            .verify(&assertion, &kid, expected)
            .await?
            .repository_id,
        "4567"
    );
    assert!(
        verifier
            .verify(&assertion, &kid, "wrong-audience")
            .await
            .is_err()
    );
    for (field, value) in [
        ("iss", json!("https://other.invalid")),
        ("repository_id", json!("04567")),
        ("jti", json!("")),
        ("iat", json!(1)),
        ("nbf", json!(valid["exp"].as_u64().unwrap() + 1)),
        ("aud", json!([expected, "something-else"])),
    ] {
        let mut changed = valid.clone();
        changed[field] = value;
        let signed = signer.sign(&changed)?;
        assert!(
            verifier.verify(&signed, &kid, expected).await.is_err(),
            "accepted invalid {field}"
        );
    }
    let other = TestGithub::new()?;
    let forged = other.sign(&valid)?;
    assert!(verifier.verify(&forged, &kid, expected).await.is_err());
    let unrelated = encode(
        &Header::new(Algorithm::HS256),
        &valid,
        &EncodingKey::from_secret(b"test"),
    )?;
    assert!(github::key_id(&unrelated).is_err());
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL with the normal Core migrations and runtime login"]
async fn workload_exchange_proves_replay_revocation_and_project_scope() -> anyhow::Result<()> {
    let admin = PostgresStore::open_admin(&std::env::var("CLOUD_ADMIN_DSN")?).await?;
    let store = Arc::new(PostgresStore::open(&std::env::var("CLOUD_DSN")?, None).await?);
    let project = admin
        .bootstrap_project("https://fixture.example", "wif-project", 2)
        .await?;
    let neighbor = admin
        .bootstrap_project("https://fixture.example", "wif-neighbor", 2)
        .await?;
    let mut database = admin.test_pool().get().await?;
    let tx = database.transaction().await?;
    let workspace: i64 = tx
        .query_one("SELECT organization FROM projects WHERE id=$1", &[&project])
        .await?
        .try_get(0)?;
    let service = PostgresStore::allocate_test_id(&tx).await?;
    let provider = PostgresStore::allocate_test_id(&tx).await?;
    let binding = PostgresStore::allocate_test_id(&tx).await?;
    let app = PostgresStore::allocate_test_id(&tx).await?;
    let audience = format!("urn:spitzli:workload:{}", "a".repeat(48));
    tx.execute("INSERT INTO principals VALUES ($1,'service')", &[&service])
        .await?;
    tx.execute(
        "INSERT INTO workload_service_accounts (workspace,id,name) VALUES ($1,$2,'test')",
        &[&workspace, &service],
    )
    .await?;
    tx.execute("INSERT INTO workload_identity_providers (workspace,id,name,audience) VALUES ($1,$2,'test',$3)", &[&workspace,&provider,&audience]).await?;
    tx.execute(
        "INSERT INTO workload_identity_bindings
        (workspace,id,service_account,provider,repository_owner_id,repository_id,subject)
        VALUES ($1,$2,$3,$4,'1234','4567','repo:spitzli/test:ref:refs/heads/main')",
        &[&workspace, &binding, &service, &provider],
    )
    .await?;
    tx.execute(
        "INSERT INTO workload_identity_grants (workspace,binding,project) VALUES ($1,$2,$3)",
        &[&workspace, &binding, &project],
    )
    .await?;
    tx.execute(
        "INSERT INTO apps (project,id,name,image,replicas,generation,state,provider)
        VALUES ($1,$2,'wif-visible','fixture.invalid/app',1,1,1,'test')",
        &[&project, &app],
    )
    .await?;
    tx.commit().await?;

    let signer = TestGithub::new()?;
    let ordinary = crate::transport::http::router(
        Api::new(store.clone()),
        Identity::new(
            "https://fixture.example".into(),
            "fixture-api".into(),
            "fixture-mcp".into(),
            Arc::new(MemoryJwksCache::default()),
        )?,
    )?;
    let first = routes(
        store.clone(),
        github::Verifier::with_test_keys(signer.keys.clone()).await?,
    )
    .merge(ordinary);
    let second = routes(
        store,
        github::Verifier::with_test_keys(signer.keys.clone()).await?,
    );
    let send =
        |router: Router, method: &'static str, path: String, token: Option<&str>, body: Body| {
            let mut request = Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json");
            if let Some(token) = token {
                request = request.header("authorization", format!("Bearer {token}"));
            }
            router.oneshot(request.body(body).unwrap())
        };
    let exchange = |router: Router, assertion: &str| {
        send(router, "POST", "/v1/workload-identity/token".into(), None,
        Body::from(json!({
            "workspace":workspace.to_string(),"provider":provider.to_string(),"binding":binding.to_string(),"assertion":assertion,
        }).to_string()))
    };
    let mut outside_claim = claims(&audience, "outside-repository");
    outside_claim["repository_owner_id"] = json!("99");
    assert_eq!(
        exchange(first.clone(), &signer.sign(&outside_claim)?)
            .await?
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let assertion = signer.sign(&claims(&audience, "one-exchange"))?;
    let workspace_lock = database.transaction().await?;
    workspace_lock
        .query_one(
            "SELECT id FROM organizations WHERE id=$1 FOR UPDATE",
            &[&workspace],
        )
        .await?;
    assert_eq!(
        exchange(first.clone(), &assertion).await?.status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    workspace_lock.commit().await?;
    let (a, b) = tokio::join!(
        exchange(first.clone(), &assertion),
        exchange(second.clone(), &assertion)
    );
    let (a, b) = (a?, b?);
    let issued = match (a.status(), b.status()) {
        (StatusCode::OK, StatusCode::UNAUTHORIZED) => a,
        (StatusCode::UNAUTHORIZED, StatusCode::OK) => b,
        pair => panic!("unexpected concurrent exchange statuses: {pair:?}"),
    };
    let payload: Value = serde_json::from_slice(&to_bytes(issued.into_body(), 4096).await?)?;
    let token = payload["accessToken"].as_str().expect("opaque token");
    assert!(
        payload["expiresIn"]
            .as_u64()
            .is_some_and(|lifetime| lifetime <= 120)
    );
    assert_eq!(payload["scope"], "apps.read");
    assert_eq!(payload["project"], project.to_string());
    let list_path = format!("/v1/workload-identity/projects/{project}/apps");
    let response = send(
        second.clone(),
        "GET",
        list_path.clone(),
        Some(token),
        Body::empty(),
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    let page: Value = serde_json::from_slice(&to_bytes(response.into_body(), 4096).await?)?;
    assert_eq!(page["apps"].as_array().unwrap().len(), 1);
    assert_eq!(page["apps"][0]["id"]["value"], app.to_string());
    assert_eq!(
        send(
            second.clone(),
            "GET",
            format!("/v1/workload-identity/projects/{neighbor}/apps"),
            Some(token),
            Body::empty()
        )
        .await?
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        send(
            second.clone(),
            "POST",
            list_path.clone(),
            Some(token),
            Body::from("{}")
        )
        .await?
        .status(),
        StatusCode::METHOD_NOT_ALLOWED
    );
    assert_eq!(
        send(
            first,
            "GET",
            format!("/v1/projects/{project}/apps"),
            Some(token),
            Body::empty()
        )
        .await?
        .status(),
        StatusCode::UNAUTHORIZED
    );
    database.execute(
        "INSERT INTO workload_identity_tokens
           (token_hash,assertion_hash,assertion_id_hash,workspace,binding,expires_at,assertion_expires_at)
         SELECT sha256(convert_to('test-token-'||id,'UTF8')),sha256(convert_to('test-assertion-'||id,'UTF8')),
                sha256(convert_to('test-jti-'||id,'UTF8')),$1,$2,now()+interval '1 minute',now()+interval '2 minutes'
         FROM generate_series(1,127) AS id",
        &[&workspace,&binding],
    ).await?;
    assert_eq!(
        exchange(
            second.clone(),
            &signer.sign(&claims(&audience, "workspace-capacity"))?
        )
        .await?
        .status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        exchange(second.clone(), &assertion).await?.status(),
        StatusCode::UNAUTHORIZED
    );
    database.execute("UPDATE workload_identity_grants SET disabled_at=clock_timestamp() WHERE (workspace,binding)=($1,$2)",
        &[&workspace,&binding]).await?;
    assert_eq!(
        send(second, "GET", list_path, Some(token), Body::empty())
            .await?
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        database
            .query_one(
                "SELECT count(*) FROM workload_exchange_audit WHERE (workspace,binding)=($1,$2)",
                &[&workspace, &binding]
            )
            .await?
            .get::<_, i64>(0),
        1
    );
    Ok(())
}
