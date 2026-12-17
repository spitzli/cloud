use spitzli_postgres::{
    PostgresBuildQueue, PostgresGithubReports, PostgresJobStore, PostgresStore,
};
use spitzli_storage::{
    app_builds::{BuildQueue, BuildStore},
    github_reports::ReportStore,
};
use std::{process::Command, sync::Arc};

use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Request, State},
    response::{IntoResponse, Response},
};
use jsonwebtoken::{DecodingKey, Validation};
use tokio::sync::{Mutex, oneshot};

use super::*;
use crate::{
    application::{builds::BuildConfig, worker},
    domain::{App, Build, Change, Key, Project},
    identity::Actor,
    storage::{
        ControlStore, WebhookDelivery,
        github_console::{ConsoleFlow, GithubConsoleStore},
    },
};

#[derive(Default)]
struct GitHub {
    check: Option<Value>,
    deployment: Option<Value>,
    statuses: Vec<Value>,
    deployment_permission: bool,
}

#[derive(Clone)]
struct Fixture {
    state: Arc<Mutex<GitHub>>,
    verify: DecodingKey,
    check_gate: Arc<Mutex<Option<CheckGate>>>,
}

struct CheckGate {
    entered: oneshot::Sender<()>,
    release: oneshot::Receiver<()>,
}

async fn github(State(fixture): State<Fixture>, request: Request<Body>) -> Response {
    let (parts, body) = request.into_parts();
    let authorization = parts.headers["authorization"].to_str().unwrap();
    let method = parts.method.as_str();
    let path = parts.uri.path();
    let input = to_bytes(body, 16_384).await.unwrap();
    let input: Value = serde_json::from_slice(&input).unwrap_or_default();
    assert_eq!(parts.headers["x-github-api-version"], "2026-03-10");
    if (method, path) == ("POST", "/app/installations/456/access_tokens") {
        let jwt = authorization.strip_prefix("Bearer ").unwrap();
        let claims =
            jsonwebtoken::decode::<Value>(jwt, &fixture.verify, &Validation::new(Algorithm::RS256))
                .unwrap()
                .claims;
        assert_eq!(claims["iss"], "123");
        assert!(claims["exp"].as_u64().unwrap() - claims["iat"].as_u64().unwrap() <= 600);
        assert_eq!(input["repository_ids"], json!([789]));
        let token = if input["permissions"] == json!({"checks":"write"}) {
            "fixture-checks"
        } else {
            assert_eq!(input["permissions"], json!({"deployments":"write"}));
            if !fixture.state.lock().await.deployment_permission {
                return StatusCode::FORBIDDEN.into_response();
            }
            "fixture-deployments"
        };
        return Json(json!({"token":token})).into_response();
    }
    if path == "/installation/repositories" {
        assert!(matches!(
            authorization,
            "Bearer fixture-checks" | "Bearer fixture-deployments"
        ));
    } else if path.contains("/deployments") {
        assert_eq!(authorization, "Bearer fixture-deployments");
    } else {
        assert_eq!(authorization, "Bearer fixture-checks");
    }
    if method == "PATCH" && path.ends_with("/check-runs/17") {
        let gate = fixture.check_gate.lock().await.take();
        if let Some(gate) = gate {
            gate.entered.send(()).unwrap();
            gate.release.await.unwrap();
        }
    }
    let mut state = fixture.state.lock().await;
    let payload = match (method, path) {
        ("GET", "/installation/repositories") => json!({
            "total_count": 1,
            "repositories": [{"id":789,"name":"fixture","owner":{"login":"spitzli"}}]
        }),
        ("GET", path) if path.ends_with("/check-runs") => {
            assert!(parts.uri.query().unwrap().contains("filter=all"));
            json!({"check_runs": state.check.iter().collect::<Vec<_>>()})
        }
        ("POST", "/repos/spitzli/fixture/check-runs") => {
            assert!(state.check.is_none());
            assert_eq!(input["head_sha"], "a".repeat(40));
            assert_eq!(input["name"], "Spitzli Build");
            assert!(
                input["details_url"]
                    .as_str()
                    .unwrap()
                    .starts_with("https://console.example/projects/")
            );
            let mut check = input;
            check["app"] = json!({"id":123});
            check["id"] = json!(17);
            state.check = Some(check);
            // GitHub applied the write, but the reporter did not receive the result.
            return StatusCode::BAD_GATEWAY.into_response();
        }
        ("PATCH", "/repos/spitzli/fixture/check-runs/17") => {
            let check = state.check.as_mut().unwrap();
            check["status"] = input["status"].clone();
            check["conclusion"] = input["conclusion"].clone();
            json!({"id":17})
        }
        ("GET", "/repos/spitzli/fixture/deployments") => {
            json!(state.deployment.iter().collect::<Vec<_>>())
        }
        ("POST", "/repos/spitzli/fixture/deployments") => {
            assert!(state.deployment.is_none());
            assert_eq!(input["ref"], "a".repeat(40));
            assert_eq!(input["auto_merge"], false);
            assert_eq!(input["required_contexts"], json!([]));
            let deployment = json!({
                "id":27, "sha":input["ref"], "environment":input["environment"],
                "payload":input["payload"], "performed_via_github_app":{"id":123}
            });
            state.deployment = Some(deployment.clone());
            deployment
        }
        ("GET", "/repos/spitzli/fixture/deployments/27/statuses") => {
            json!(state.statuses.last().into_iter().collect::<Vec<_>>())
        }
        ("POST", "/repos/spitzli/fixture/deployments/27/statuses") => {
            assert_eq!(input["auto_inactive"], false);
            let mut update = input;
            update["performed_via_github_app"] = json!({"id":123});
            state.statuses.push(update.clone());
            if update["state"] == "success" {
                return StatusCode::BAD_GATEWAY.into_response();
            }
            json!({"id":37})
        }
        _ => panic!("unexpected fixture request {method} {path}"),
    };
    Json(payload).into_response()
}

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL sandbox"]
async fn github_reports_recover_http_writes_and_wait_for_the_matched_rollout() -> anyhow::Result<()>
{
    let admin = PostgresStore::open_admin(&std::env::var("CLOUD_ADMIN_DSN")?).await?;
    let api_dsn = std::env::var("CLOUD_DSN")?;
    let reporter_dsn = std::env::var("CLOUD_REPORTER_DSN")?;
    let queue = PostgresGithubReports::open(&reporter_dsn).await?;
    assert!(PostgresGithubReports::open(&api_dsn).await.is_err());
    let owner = Actor {
        issuer: "https://issuer.example".into(),
        subject: "github-report-test-owner".into(),
        expiry: u64::MAX,
        scopes: None,
        mcp_token_hash: None,
    };
    let project = Project(
        admin
            .bootstrap_project(&owner.issuer, &owner.subject, 2)
            .await?,
    );
    let store = PostgresStore::open(&api_dsn, Some("github-fixture".into())).await?;
    let image = format!("localhost:5000/fixture@sha256:{}", "a".repeat(64));
    let created = store
        .accept(
            &owner,
            project,
            Key::parse(Some("report-fixture-app"))?,
            Change::create("report-fixture".into(), image.clone(), None, None)?,
        )
        .await?;
    let app = App::parse(created.app)?;
    let runtime_jobs = PostgresJobStore::open(&std::env::var("CLOUD_WORKER_DSN")?).await?;
    let provider = spitzli_fixture_provider::Fixture::open(&std::env::var("FIXTURE_DSN")?).await?;
    assert!(worker::step(&runtime_jobs, "github-fixture", &provider).await?);
    let dir = tempfile::tempdir()?;
    let private = dir.path().join("app.pem");
    let public = dir.path().join("app.pub");
    assert!(
        Command::new("openssl")
            .arg("genrsa")
            .arg("-out")
            .arg(&private)
            .arg("2048")
            .status()?
            .success()
    );
    assert!(
        Command::new("openssl")
            .args(["pkey", "-pubout", "-in"])
            .arg(&private)
            .arg("-out")
            .arg(&public)
            .status()?
            .success()
    );
    let settings = format!(
        r#"
builder: /unused/builder
projects:
  "{}":
    remote:
      url: https://github.com/spitzli/fixture.git
      username: git
      token_file: /unused/git-token
    allowed_ref: refs/heads/main
    publish_repository: localhost:6000/fixture
    deploy_repository: localhost:5000/fixture
    provider_instance: github-fixture
    github_webhook:
      app: "{}"
      repository_id: 789
      secret_file: /unused/github-webhook-secret
    github_reporting:
      app_id: 123
      installation_id: 456
      private_key_file: {}
      details_url: "https://console.example/projects/{{project}}/apps/{{app}}/builds/{{build}}"
      environment_url: https://fixture.spitzli.space/
"#,
        project.0,
        app.0,
        private.display()
    );
    let sources = Arc::new(yaml_serde::from_str::<BuildConfig>(&settings)?.validate()?);
    let (_, target) = sources.github_reports().next().unwrap();
    let rebound = yaml_serde::from_str::<BuildConfig>(
        &settings.replace("installation_id: 456", "installation_id: 457"),
    )?
    .validate()?;
    let (_, wrong_target) = rebound.github_reports().next().unwrap();
    let store = store.with_build_sources(Some(sources.clone()));
    let db = admin.test_pool().get().await?;
    verify_console_link(&store, &owner, project, app).await?;
    assert!(
        db.query_opt("SELECT 1 FROM app_builds WHERE project=$1", &[&project.0])
            .await?
            .is_none()
    );
    let fixture = Fixture {
        state: Arc::new(Mutex::new(GitHub::default())),
        verify: DecodingKey::from_rsa_pem(&std::fs::read(public)?)?,
        check_gate: Arc::new(Mutex::new(None)),
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let mut reporter = Reporter::new(client()?, target);
    reporter.origin = Url::parse(&format!("http://{}/", listener.local_addr()?))?;
    let router = Router::new().fallback(github).with_state(fixture.clone());
    let mock = tokio::spawn(async move { axum::serve(listener, router).await });
    let builder = PostgresBuildQueue::open(&std::env::var("CLOUD_BUILDER_DSN")?).await?;

    let manual = store
        .queue_build(
            &owner,
            project,
            app,
            1,
            &"b".repeat(40),
            Key::parse(Some("manual"))?,
        )
        .await?;
    let manual_id = Build::parse(manual.id)?.0;
    assert!(queue.claim(project, target).await?.is_none());
    let manual_claim = builder.claim_build(&[project.0]).await?.unwrap();
    store
        .finish_build(
            &manual_claim,
            Err(wire::cloud::FailureCode::ProviderFailed),
            None,
        )
        .await?;
    admin.init_webhook_actor(project, app).await?;
    let digest = "a".repeat(64);
    let traceparent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";
    let delivery = || WebhookDelivery {
        integration: "github",
        id: "github-report-delivery",
        payload_sha256: &digest,
        traceparent: Some(traceparent),
    };
    let commit = "a".repeat(40);
    let accepted = store
        .enqueue_webhook_build(project, app, &commit, delivery())
        .await?
        .unwrap();
    assert_eq!(
        store
            .enqueue_webhook_build(project, app, &commit, delivery())
            .await?
            .unwrap(),
        accepted,
    );
    let build = Build::parse(accepted.id)?.0;
    assert!(queue.claim(project, wrong_target).await?.is_none());
    let (first, competitor) =
        tokio::join!(queue.claim(project, target), queue.claim(project, target));
    let (first, competitor) = (first?, competitor?);
    assert_ne!(first.is_some(), competitor.is_some());
    let job = first.or(competitor).unwrap();
    assert!(matches!(job.kind, ReportKind::Check));
    assert_eq!(job.state, 1);
    assert!(matches!(
        reporter.send(&job).await,
        Err(ReportError::Http(StatusCode::BAD_GATEWAY))
    ));
    db.execute(
        "UPDATE github_build_reports SET lease_until=now() WHERE project=$1 AND build=$2",
        &[&project.0, &build],
    )
    .await?;

    let claimed = builder.claim_build(&[project.0]).await?.unwrap();
    assert_eq!(claimed.traceparent.as_deref(), Some(traceparent));
    let mut restarted = Reporter::new(client()?, target);
    restarted.origin = reporter.origin.clone();
    let running = queue.claim(project, target).await?.unwrap();
    assert_eq!(running.state, 2);
    assert!(!queue.complete(&job, Some(99)).await?);
    assert!(
        queue
            .complete(&running, Some(restarted.send(&running).await?))
            .await?
    );
    store.finish_build(&claimed, Ok(image), None).await?;
    let op = db
        .query_one(
            "SELECT operation FROM app_builds WHERE project=$1 AND id=$2",
            &[&project.0, &build],
        )
        .await?
        .get::<_, i64>(0);
    let queued_traceparent: Option<String> = db
        .query_one(
            "SELECT traceparent FROM operations WHERE project=$1 AND id=$2",
            &[&project.0, &op],
        )
        .await?
        .get(0);
    assert_eq!(queued_traceparent.as_deref(), Some(traceparent));
    db.execute(
        "UPDATE operations SET state=5 WHERE project=$1 AND id=$2",
        &[&project.0, &op],
    )
    .await?;
    let pending_check = queue.claim(project, target).await?.unwrap();
    assert_eq!(pending_check.state, 3);
    assert!(queue.complete(&pending_check, None).await?);
    let rollout = queue.claim(project, target).await?.unwrap();
    assert!(matches!(rollout.kind, ReportKind::Deployment));
    assert_eq!(rollout.state, 2);
    assert!(matches!(
        restarted.send(&rollout).await,
        Err(ReportError::Http(StatusCode::FORBIDDEN))
    ));
    assert!(queue.complete(&rollout, None).await?);
    fixture.state.lock().await.deployment_permission = true;
    db.execute(
        "UPDATE github_build_reports SET deployment_retry_at=now() WHERE project=$1 AND build=$2",
        &[&project.0, &build],
    )
    .await?;
    let rollout = queue.claim(project, target).await?.unwrap();
    assert!(
        queue
            .complete(&rollout, Some(restarted.send(&rollout).await?))
            .await?
    );
    assert!(queue.claim(project, target).await?.is_none());

    let (runtime, conn) = tokio_postgres::connect(&reporter_dsn, tokio_postgres::NoTls).await?;
    let connection = tokio::spawn(conn);
    runtime
        .query_one(
            "SELECT set_config('cloud.project',$1,false)",
            &[&project.0.to_string()],
        )
        .await?;
    assert!(
        runtime
            .query("SELECT id FROM app_builds WHERE id=$1", &[&manual_id])
            .await?
            .is_empty()
    );
    assert!(
        runtime
            .query("SELECT id FROM operations WHERE id<>$1", &[&op])
            .await?
            .is_empty()
    );
    assert!(
        runtime
            .query("SELECT actor FROM app_builds", &[])
            .await
            .is_err()
    );
    assert!(
        runtime
            .query("SELECT text FROM build_logs", &[])
            .await
            .is_err()
    );
    assert!(
        runtime
            .execute("UPDATE operations SET state=3", &[])
            .await
            .is_err()
    );
    assert!(
        runtime
            .execute(
                "UPDATE github_build_reports SET binding_sha256=binding_sha256",
                &[]
            )
            .await
            .is_err()
    );
    runtime
        .query_one("SELECT set_config('cloud.project','0',false)", &[])
        .await?;
    assert!(
        runtime
            .query("SELECT build FROM github_build_reports", &[])
            .await?
            .is_empty()
    );
    drop(runtime);
    connection.await??;

    db.execute(
        "UPDATE operations SET state=3 WHERE project=$1 AND id=$2",
        &[&project.0, &op],
    )
    .await?;
    let ready = queue.claim(project, target).await?.unwrap();
    assert_eq!(ready.state, 3);
    assert!(matches!(
        restarted.send(&ready).await,
        Err(ReportError::Http(StatusCode::BAD_GATEWAY))
    ));
    db.execute("UPDATE github_build_reports SET lease_until=now(), check_retry_at=now() WHERE project=$1 AND build=$2", &[&project.0, &build]).await?;
    let (entered, writing) = oneshot::channel();
    let (release, resume) = oneshot::channel();
    *fixture.check_gate.lock().await = Some(CheckGate {
        entered,
        release: resume,
    });
    let (stop, receiver) = tokio::sync::watch::channel(());
    let mut draining = Reporter::new(client()?, target);
    draining.origin = restarted.origin.clone();
    tokio::time::timeout(Duration::from_secs(8), async {
        tokio::try_join!(
            crate::application::github_reports::run_reporters(
                &queue,
                vec![(project, target, draining)],
                receiver
            ),
            async {
                writing.await?;
                drop(stop);
                release.send(()).unwrap();
                Ok::<(), anyhow::Error>(())
            },
        )
    })
    .await??;
    assert_eq!(
        db.query_one(
            "SELECT check_state FROM github_build_reports WHERE project=$1 AND build=$2",
            &[&project.0, &build]
        )
        .await?
        .get::<_, i32>(0),
        3
    );
    let replay = queue.claim(project, target).await?.unwrap();
    assert!(matches!(replay.kind, ReportKind::Deployment));
    assert_eq!(replay.state, 3);
    assert!(
        queue
            .complete(&replay, Some(restarted.send(&replay).await?))
            .await?
    );
    assert!(queue.claim(project, target).await?.is_none());
    let state = fixture.state.lock().await;
    assert_eq!(state.check.as_ref().unwrap()["conclusion"], "success");
    assert_eq!(state.statuses.len(), 2);
    assert_eq!(state.statuses[0]["state"], "in_progress");
    assert!(state.statuses[0].get("environment_url").is_none());
    assert_eq!(state.statuses[1]["state"], "success");
    assert_eq!(
        state.statuses[1]["environment_url"],
        "https://fixture.spitzli.space/"
    );
    assert_eq!(
        state.statuses[1]["log_url"],
        state.check.as_ref().unwrap()["details_url"]
    );
    mock.abort();
    Ok(())
}

async fn verify_console_link(
    store: &PostgresStore,
    actor: &Actor,
    project: Project,
    app: App,
) -> anyhow::Result<()> {
    let target = store
        .github_console_link_target(actor, project, app)
        .await?;
    let state = "a".repeat(64);
    let session = "b".repeat(64);
    let other_session = "c".repeat(64);
    let verifier = "d".repeat(43);
    let request = "e".repeat(32);
    let flow = ConsoleFlow {
        state_hash: &state,
        session_hash: &session,
    };
    let wrong = ConsoleFlow {
        state_hash: &state,
        session_hash: &other_session,
    };
    store
        .begin_github_console_link(actor, &target, &flow, &verifier, &request)
        .await?;
    assert!(
        store
            .claim_github_console_link(actor, &target, &wrong)
            .await
            .is_err()
    );
    let outsider = Actor {
        subject: "unbound-github-console-user".into(),
        ..actor.clone()
    };
    assert!(
        store
            .claim_github_console_link(&outsider, &target, &flow)
            .await
            .is_err()
    );
    assert!(
        store
            .github_console_linked(actor, Project(project.0 + 1), app)
            .await
            .is_err()
    );
    assert_eq!(
        store
            .claim_github_console_link(actor, &target, &flow)
            .await?,
        (verifier.clone(), request.clone())
    );
    assert!(
        store
            .claim_github_console_link(actor, &target, &flow)
            .await
            .is_err()
    );
    store
        .confirm_github_console_link(actor, &target, &flow)
        .await?;
    assert_eq!(
        store.github_console_linked(actor, project, app).await?,
        (true, 789)
    );
    assert!(
        store
            .confirm_github_console_link(actor, &target, &flow)
            .await
            .is_err()
    );

    let next = "f".repeat(64);
    let next_flow = ConsoleFlow {
        state_hash: &next,
        session_hash: &session,
    };
    store
        .begin_github_console_link(actor, &target, &next_flow, &verifier, &request)
        .await?;
    store
        .claim_github_console_link(actor, &target, &next_flow)
        .await?;
    store
        .unlink_github_console(actor, &target, &request)
        .await?;
    assert!(
        store
            .confirm_github_console_link(actor, &target, &next_flow)
            .await
            .is_err()
    );
    assert_eq!(
        store.github_console_linked(actor, project, app).await?,
        (false, 789)
    );
    Ok(())
}
