use super::*;
use anyhow::{Context, ensure};
use axum::body::Bytes;
use plugin_server::secrets::InstallationSecrets;
use spitzli_postgres::plugin_runtime::{self, Runtime};
use std::path::{Path, PathBuf};
use tokio::sync::OnceCell;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Config {
    namespace: String,
    dsn_file: PathBuf,
    actions: BTreeSet<String>,
    #[serde(default)]
    webhooks: BTreeMap<String, String>,
    secret_directory: Option<PathBuf>,
}
pub struct Binding {
    pub namespace: String,
    dsn: PathBuf,
    project: i64,
    db: OnceCell<Runtime>,
    webhooks: BTreeMap<String, String>,
    mount: Option<InstallationSecrets>,
}
impl Binding {
    pub fn new(
        c: Config,
        root: &Path,
        scope: &catalog::Scope,
        releases: &mut [catalog::Release],
    ) -> anyhow::Result<Self> {
        ensure!(
            scope.kind == "project" && catalog::slug(&c.namespace),
            "a runtime needs a fixed project and namespace"
        );
        let project = scope
            .id
            .as_deref()
            .and_then(wire::id::parse)
            .context("missing project")?;
        let mut schemas = plugin_runtime::schemas();
        for name in &c.actions {
            let mut schema = schemas.remove(name).context("unknown runtime capability")?;
            if let Some(fields) = schema["properties"].as_object_mut() {
                fields.remove("operation_id");
            }
            if let Some(required) = schema["required"].as_array_mut() {
                required.retain(|v| v != "operation_id");
            }
            for r in releases.iter_mut() {
                ensure!(!r.actions.contains_key(name), "runtime action collision");
                let permission = format!("runtime.{name}");
                r.permissions.insert(permission.clone());
                r.actions.insert(
                    name.clone(),
                    catalog::Action {
                        title: name.replace('.', " "),
                        write: plugin_runtime::is_write(name),
                        permission,
                        input: catalog::Shape::new(None, Some(schema.clone()))?,
                        output: catalog::Shape::new(None, Some(json!({"type":"object"})))?,
                        runtime: true,
                    },
                );
            }
        }
        let mount = if c.webhooks.is_empty() {
            None
        } else {
            for name in c.webhooks.keys() {
                ensure!(
                    catalog::slug(name) && name.len() <= 63,
                    "invalid hook endpoint"
                );
                for r in releases.iter_mut() {
                    r.permissions.insert(format!("webhooks.{name}"));
                }
            }
            Some(InstallationSecrets::mount(
                &root.join(
                    c.secret_directory
                        .context("missing hook secret directory")?,
                ),
                c.webhooks.values().map(String::as_str),
            )?)
        };
        ensure!(
            releases.iter().all(|r| r.permissions.len() <= 64),
            "too many grants"
        );
        Ok(Self {
            namespace: c.namespace,
            dsn: root.join(c.dsn_file),
            project,
            db: OnceCell::new(),
            webhooks: c.webhooks,
            mount,
        })
    }
    async fn db(&self) -> Outcome<&Runtime> {
        self.db
            .get_or_try_init(|| Runtime::open(&self.namespace, &self.dsn))
            .await
            .map_err(|_| DOWN)
    }
    pub async fn run(
        &self,
        request: &str,
        method: &str,
        mut input: Value,
        op: &str,
    ) -> Outcome<Value> {
        if plugin_runtime::is_write(method) {
            input["operation_id"] = json!(op)
        }
        self.db()
            .await?
            .dispatch(self.project, request, method, input)
            .await
            .map_err(|e| Status::from_u16(e.status_code()).unwrap_or(DOWN))
    }
}

pub async fn receive(
    State(admin): State<Admin>,
    axum::extract::Path((id, name)): axum::extract::Path<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Outcome<Status> {
    let catalog = admin.control.as_ref().ok_or(MISSING)?;
    let binding = catalog
        .approvals
        .get(&id)
        .and_then(|i| i.runtime.as_ref())
        .ok_or(MISSING)?;
    let alias = binding.webhooks.get(&name).ok_or(MISSING)?;
    if headers.get_all("spitzli-signature").iter().count() != 1 {
        return Err(DENY);
    }
    let signature = headers["spitzli-signature"].to_str().map_err(|_| DENY)?;
    let snapshot = state::Snapshot::read(&admin).await?;
    catalog.ready(&snapshot, &id)?;
    if !snapshot
        .get(&id)?
        .grants
        .contains(&format!("webhooks.{name}"))
    {
        return Err(DENY);
    }
    let secret = binding
        .mount
        .as_ref()
        .ok_or(DENY)?
        .read(alias)
        .await
        .map_err(|_| DOWN)?;
    let request = super::super::accounts::request_id().map_err(|_| DOWN)?;
    binding
        .db()
        .await?
        .accept_webhook(
            binding.project,
            &request,
            &name,
            secret.expose(),
            signature,
            &body,
        )
        .await
        .map_err(|e| Status::from_u16(e.status_code()).unwrap_or(DOWN))?;
    tracing::info!(%request,%id,%name,"plugin webhook accepted");
    Ok(Status::NO_CONTENT)
}

pub async fn scheduler(admin: Admin) {
    let Some(ref catalog) = admin.control else {
        return;
    };
    if !catalog.approvals.values().any(|a| a.runtime.is_some()) {
        return;
    }
    let mut tick = tokio::time::interval(std::time::Duration::from_secs(30));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        for (id, approval) in &catalog.approvals {
            let Some(binding) = &approval.runtime else {
                continue;
            };
            let Ok(s) = state::Snapshot::read(&admin).await else {
                continue;
            };
            if catalog.ready(&s, id).is_err()
                || !s.installations[id].grants.contains("runtime.jobs.tick")
            {
                continue;
            }
            if let Ok(db) = binding.db().await
                && db.tick(binding.project).await.is_err()
            {
                tracing::warn!(%id,"plugin schedule deferred")
            }
        }
    }
}
