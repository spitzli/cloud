//! Installation-scoped staff decisions. A missing policy is an outage, never a fallback.
mod model;
mod routes;

use super::installation_config::{Admin, step_up};
use crate::{
    identity::{IdentityBinding, OperatorIdentity},
    storage::{InstallationStore, installation_config::OperatorIamChange},
};
use axum::{
    Json, Router,
    extract::{Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    time::{SystemTime, UNIX_EPOCH},
};
use wire::cloud::FailureCode;

const DOWN: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
const DENY: StatusCode = StatusCode::FORBIDDEN;
type Outcome<T> = Result<T, StatusCode>;

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}
fn request_id() -> Outcome<String> {
    let mut id = [0; 16];
    getrandom::fill(&mut id).map_err(|_| DOWN)?;
    Ok(hex::encode(id))
}
struct Policy {
    revision: i64,
    state: model::State,
}
impl Policy {
    async fn load(op: &OperatorIdentity, db: &dyn InstallationStore) -> Outcome<Self> {
        let (installation, issuer, home) = op.iam_scope().ok_or(DENY)?;
        let mut doc = db
            .read_operator_iam()
            .await
            .map_err(|_| DOWN)?
            .ok_or(DOWN)?;
        if doc["installation"] != installation || doc["issuer"] != issuer || doc["home"] != home {
            return Err(DOWN);
        }
        Ok(Self {
            revision: doc["revision"].as_i64().ok_or(DOWN)?,
            state: serde_json::from_value(doc["document"].take()).map_err(|_| DOWN)?,
        })
    }
    async fn save(
        &self,
        op: &OperatorIdentity,
        db: &dyn InstallationStore,
        actor: &str,
        action: &str,
    ) -> Outcome<()> {
        let (installation, issuer, home) = op.iam_scope().ok_or(DENY)?;
        let id = request_id()?;
        let changed = db
            .change_operator_iam(&OperatorIamChange {
                installation,
                issuer,
                home: &home,
                expected: self.revision,
                document: &serde_json::to_value(&self.state).map_err(|_| DOWN)?,
                viewers: &self.state.subjects(now()),
                actor,
                action,
                request_id: &id,
            })
            .await
            .map_err(|_| DOWN)?;
        if !changed {
            return Err(StatusCode::CONFLICT);
        }
        tracing::info!(request_id=%id,installation,operation=action,revision=self.revision+1,"operator IAM changed");
        Ok(())
    }
}

// Explicit, insert-only administrative command. Not called by config-serve.
pub async fn initialize(op: &OperatorIdentity, db: &dyn InstallationStore) -> anyhow::Result<()> {
    let (_, owners) = op.allowlist();
    anyhow::ensure!(
        owners.len() == 1 && op.iam_scope().is_some(),
        "initialize with one explicit owner and a staff organization"
    );
    Policy {
        revision: 0,
        state: model::State::bootstrap(&owners),
    }
    .save(op, db, &owners[0], "bootstrap")
    .await
    .map_err(|status| anyhow::anyhow!("IAM initialization rejected ({status})"))
}
pub async fn viewers(
    op: &OperatorIdentity,
    db: &dyn InstallationStore,
) -> anyhow::Result<Vec<String>> {
    Ok(Policy::load(op, db)
        .await
        .map_err(|_| anyhow::anyhow!("operator IAM not initialized or scope mismatch"))?
        .state
        .subjects(now()))
}
pub(super) fn managed(admin: &Admin) -> bool {
    admin
        .operator
        .as_ref()
        .is_some_and(|op| op.iam_scope().is_some())
}

struct Access<'a> {
    actor: IdentityBinding<'a>,
    email: Option<String>,
    policy: Policy,
    permissions: BTreeSet<String>,
}
async fn resolve<'a>(admin: &'a Admin, h: &HeaderMap, join: bool) -> Outcome<Access<'a>> {
    let op = admin.operator.as_ref().ok_or(DENY)?;
    if op.iam_scope().is_none() {
        return Err(StatusCode::NOT_FOUND);
    }
    if h.get_all(header::AUTHORIZATION).iter().count() != 1
        || h.get_all("x-spitzli-step-up").iter().count() > 1
    {
        return Err(DENY);
    }
    let (actor, email) = op.verified_staff(h).await.map_err(|err| match err.code {
        FailureCode::Forbidden => DENY,
        FailureCode::Unavailable => DOWN,
        _ => StatusCode::UNAUTHORIZED,
    })?;
    let policy = Policy::load(op, admin.settings.as_ref()).await?;
    let permissions = policy.state.permissions(actor.subject(), now());
    if !join && !permissions.contains("operator.console.read") {
        return Err(DENY);
    }
    Ok(Access {
        actor,
        email,
        policy,
        permissions,
    })
}

pub(super) async fn check<'a>(
    admin: &'a Admin,
    h: &HeaderMap,
    permission: &str,
) -> Outcome<IdentityBinding<'a>> {
    let access = resolve(admin, h, false).await?;
    if !access.permissions.contains(permission) {
        return Err(DENY);
    }
    Ok(access.actor)
}

pub(super) async fn enforce(State(admin): State<Admin>, req: Request, next: Next) -> Response {
    if !managed(&admin) {
        return next.run(req).await;
    }
    let path = req.uri().path();
    if req.method() == axum::http::Method::POST
        && matches!(
            path.split('/').collect::<Vec<_>>().as_slice(),
            ["", "v1", "operator", "plugin-control", "webhooks", _, _]
        )
    {
        return next.run(req).await;
    }
    if req.headers().get_all("x-spitzli-require").iter().count() > 1 {
        return DENY.into_response();
    }
    // A controller probe verifies its own action. It never needs a config snapshot.
    if path == "/v1/operator/config"
        && req.method() == axum::http::Method::HEAD
        && req
            .headers()
            .get("x-spitzli-require")
            .is_some_and(|v| v == "operator.updates.manage")
    {
        return match me(State(admin), req.headers().clone()).await {
            Ok(_) => StatusCode::NO_CONTENT.into_response(),
            Err(status) => status.into_response(),
        };
    }
    let permission = routes::permission(req.method(), path);
    if permission.is_empty() {
        return DENY.into_response();
    }
    if let Err(status) = check(&admin, req.headers(), permission).await {
        tracing::warn!(
            permission,
            status = status.as_u16(),
            "operator permission denied"
        );
        return status.into_response();
    }
    next.run(req).await
}

pub(super) fn router() -> Router<Admin> {
    Router::new()
        .route("/v1/operator/me", get(me))
        .route("/v1/operator/automation/{resource}", get(automation))
        .route("/v1/operator/iam", get(snapshot).post(change))
        .route("/v1/operator/iam/accept", post(accept))
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024))
        .layer(axum::middleware::map_response(
            |mut r: Response| async move {
                r.headers_mut()
                    .insert(header::CACHE_CONTROL, "private, no-store".parse().unwrap());
                r
            },
        ))
}
async fn me(State(admin): State<Admin>, h: HeaderMap) -> Outcome<Json<Value>> {
    let access = resolve(&admin, &h, false).await?;
    if h.get_all("x-spitzli-require").iter().count() > 1 {
        return Err(DENY);
    }
    if let Some(required) = h.get("x-spitzli-require") {
        let mut sensitive = false;
        for key in required.to_str().map_err(|_| DENY)?.split(',') {
            if !access.permissions.contains(key) {
                return Err(DENY);
            }
            sensitive |= key.ends_with(".credentials") || key == "operator.updates.manage";
        }
        if sensitive {
            step_up(&admin, &h, &access.actor).await.map_err(|status| {
                if status == DENY {
                    StatusCode::PRECONDITION_REQUIRED
                } else {
                    status
                }
            })?
        }
    }
    Ok(Json(
        json!({"subject":access.actor.subject(),"permissions":access.permissions,"namedStaff":true,"revision":access.policy.revision}),
    ))
}
async fn snapshot(State(admin): State<Admin>, h: HeaderMap) -> Outcome<Json<Value>> {
    let a = resolve(&admin, &h, false).await?;
    let read = a.permissions.contains("operator.iam.read");
    let audit = a.permissions.contains("operator.audit.read");
    let manage = a.permissions.contains("operator.iam.manage");
    if !read && !audit {
        return Err(DENY);
    }
    let mut doc = a.policy.state.snapshot(now());
    if let Some(rows) = doc["members"].as_array_mut() {
        for row in rows {
            if row["subject"] == a.actor.subject() && row["email"].is_null() {
                row["email"] = json!(a.email);
            }
        }
    }
    if !read {
        for k in ["members", "groups", "roles", "permissions"] {
            doc[k] = json!([])
        }
    }
    if !manage {
        doc["services"] = json!([]);
        doc["invitations"] = json!([])
    }
    if !audit {
        doc["audit"] = json!([])
    }
    doc["revision"] = json!(a.policy.revision);
    doc["canRead"] = json!(read);
    doc["canAudit"] = json!(audit);
    doc["canManage"] = json!(manage);
    Ok(Json(doc))
}
async fn change(
    State(admin): State<Admin>,
    h: HeaderMap,
    Json(command): Json<Value>,
) -> Outcome<Json<Value>> {
    let mut a = resolve(&admin, &h, false).await?;
    if !a.permissions.contains("operator.iam.manage") {
        return Err(DENY);
    }
    step_up(&admin, &h, &a.actor).await?;
    if h.get_all(header::IF_MATCH).iter().count() != 1
        || h.get(header::IF_MATCH).and_then(|v| v.to_str().ok())
            != Some(format!("\"{}\"", a.policy.revision).as_str())
    {
        return Err(StatusCode::PRECONDITION_FAILED);
    }
    let action = command["action"]
        .as_str()
        .ok_or(StatusCode::BAD_REQUEST)?
        .to_owned();
    if action == "invite"
        && a.email
            .as_ref()
            .zip(command["email"].as_str())
            .is_some_and(|(mine, target)| mine.eq_ignore_ascii_case(target.trim()))
    {
        return Err(StatusCode::CONFLICT);
    }
    let response = a.policy.state.mutate(a.actor.subject(), command, now())?;
    a.policy
        .save(
            admin.operator.as_ref().ok_or(DENY)?,
            admin.settings.as_ref(),
            a.actor.subject(),
            &action,
        )
        .await?;
    Ok(Json(response))
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Acceptance {
    token: String,
}
async fn accept(
    State(admin): State<Admin>,
    h: HeaderMap,
    Json(input): Json<Acceptance>,
) -> Outcome<StatusCode> {
    let mut a = resolve(&admin, &h, true).await?;
    if !a.policy.state.accept(
        a.actor.subject(),
        a.email.as_deref().ok_or(DENY)?,
        &input.token,
        now(),
    )? {
        return Ok(StatusCode::NO_CONTENT);
    }
    a.policy
        .save(
            admin.operator.as_ref().ok_or(DENY)?,
            admin.settings.as_ref(),
            a.actor.subject(),
            "accept",
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    after: Option<String>,
}

// Machine principals never become IdentityBinding or enter the staff router.
// Return an allowlisted projection only, not a credential-bearing provider document.
async fn automation(
    State(admin): State<Admin>,
    axum::extract::Path(resource): axum::extract::Path<String>,
    axum::extract::Query(query): axum::extract::Query<Cursor>,
    h: HeaderMap,
) -> Outcome<Json<Value>> {
    if h.get_all(header::AUTHORIZATION).iter().count() != 1 || h.contains_key(header::ORIGIN) {
        return Err(DENY);
    }
    let token = h
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer opsa_"))
        .filter(|v| v.len() == 64)
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let op = admin.operator.as_ref().ok_or(DENY)?;
    let policy = Policy::load(op, admin.settings.as_ref()).await?;
    let (id, permissions) = policy
        .state
        .service(&format!("opsa_{token}"), now())
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let required = match resource.as_str() {
        "billing" => "operator.billing.read",
        "offerings" => "operator.offerings.read",
        "instances" => "operator.instances.read",
        _ => return Err(StatusCode::NOT_FOUND),
    };
    let allowed = permissions.contains(required);
    tracing::info!(request_id=%request_id()?,service=%id,permission=required,allowed,"operator automation decision");
    if !allowed {
        return Err(DENY);
    }
    if query.after.is_some() && resource != "instances" {
        return Err(StatusCode::BAD_REQUEST);
    }
    match resource.as_str() {
        "billing" => {
            let doc = admin.settings.billing_policy().await.map_err(|_| DOWN)?;
            Ok(Json(
                json!({"policyRevision":doc["revision"],"policyEnabled":doc["policy"]["enabled"].as_bool().unwrap_or(false),
            "grantCount":doc["policy"]["grants"].as_array().map_or(0,Vec::len)}),
            ))
        }
        "offerings" => {
            let data = admin.settings.offerings().await.map_err(|_| DOWN)?;
            let rows=data.as_array().ok_or(DOWN)?.iter().map(|row|json!({"id":row["id"],"slug":row["slug"],"activeRevision":row["activeRevision"]})).collect::<Vec<_>>();
            Ok(Json(json!({"items":rows})))
        }
        "instances" => {
            let after = match query.after {
                Some(id) => wire::id::parse(&id).ok_or(StatusCode::BAD_REQUEST)?,
                None => 0,
            };
            let data = admin
                .settings
                .operator_instances(None, None, None, after)
                .await
                .map_err(|_| DOWN)?;
            let items = data.as_array().ok_or(DOWN)?;
            let next = (items.len() > 50).then(|| items[49]["id"].clone());
            let rows=items.iter().take(50).map(|row|json!({"id":row["id"],"state":row["state"],"offering":row["offering"],"revision":row["revision"]})).collect::<Vec<_>>();
            Ok(Json(json!({"items":rows,"nextCursor":next})))
        }
        _ => Err(DENY),
    }
}
