use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::Read as _,
    os::unix::fs::MetadataExt as _,
    path::Path,
    sync::Arc,
};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path as RoutePath, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};
use subtle::ConstantTimeEq as _;
use wire::cloud::FailureCode;

use crate::{
    extension::{ExtensionContract, ExtensionFiles, validate},
    identity::{IdentityBinding, OperatorIdentity},
    storage::{
        InstallationStore,
        installation_config::{SaveError, Snapshot},
    },
};

#[derive(Clone)]
pub(super) struct Admin {
    pub(super) control: Option<Arc<super::plugin_control::Catalog>>,
    pub(super) organization_connector:
        Option<super::identity_organizations::ExternalOrganizationConnector>,
    pub(super) settings: Arc<dyn InstallationStore>,
    credential: Option<Arc<[u8]>>,
    pub(super) operator: Option<OperatorIdentity>,
    pub(super) saas: Arc<super::saas::Catalog>,
    plugins: Arc<BTreeMap<String, OperatorPlugin>>,
    pub(super) identity_management: Option<crate::identity_management::IdentityManagement>,
}

struct OperatorPlugin {
    contract: ExtensionContract,
    instances: BTreeSet<String>,
}

pub fn operator_router(
    settings: Arc<dyn InstallationStore>,
    token_file: Option<&Path>,
    operator: Option<OperatorIdentity>,
    plugin_files: Vec<ExtensionFiles>,
    saas: super::saas::Catalog,
    identity_management: Option<crate::identity_management::IdentityManagement>,
    organization_connector: Option<super::identity_organizations::ExternalOrganizationConnector>,
) -> anyhow::Result<Router> {
    anyhow::ensure!(
        token_file.is_some() != operator.is_some(),
        "configure exactly one authentication mode: operator identity or service credential"
    );
    anyhow::ensure!(
        (identity_management.is_none() && organization_connector.is_none()) || operator.is_some(),
        "identity management requires operator identity authentication"
    );
    let credential = token_file.map(service_credential).transpose()?;
    let configured = plugin_files
        .into_iter()
        .map(|files| {
            let instances = if files.providers.is_empty() {
                BTreeSet::from(["default".into()])
            } else {
                files
                    .providers
                    .into_iter()
                    .map(|provider| provider.instance)
                    .collect()
            };
            Ok(OperatorPlugin {
                contract: validate(&files.manifest, &files.descriptors)?,
                instances,
            })
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    ExtensionContract::validate_catalog(configured.iter().map(|plugin| &plugin.contract))?;
    let plugins = configured
        .into_iter()
        .map(|plugin| (plugin.contract.namespace().to_owned(), plugin))
        .collect();

    let control = std::env::var_os("CLOUD_PLUGIN_CATALOG")
        .map(|path| super::plugin_control::Catalog::open(Path::new(&path)).map(Arc::new))
        .transpose()?;
    anyhow::ensure!(
        control.is_none() || operator.is_some(),
        "plugin control requires operator identity"
    );
    let admin = Admin {
        control,
        saas: Arc::new(saas),
        settings,
        credential,
        operator,
        plugins: Arc::new(plugins),
        identity_management,
        organization_connector,
    };
    super::plugin_control::startup(&admin);
    Ok(Router::new()
        .route("/v1/operator/config", get(snapshot).put(replace))
        .route(
            "/v1/operator/plugin/{instance}",
            get(plugin_snapshot).put(plugin_replace),
        )
        .route("/v1/operator/plugins", get(plugin_catalog))
        .route(
            "/v1/operator/plugins/{namespace}/{instance}",
            get(plugin_snapshot).put(plugin_replace),
        )
        .merge(super::identity_settings::router())
        .merge(super::identity_organizations::router())
        .merge(super::offerings::router())
        .merge(super::billing::router())
        .merge(super::plugin_control::router())
        .layer(DefaultBodyLimit::max(128 * 1024))
        .merge(super::saas::router())
        .route_layer(axum::middleware::from_fn_with_state(
            admin.clone(),
            super::operator_iam::enforce,
        ))
        .merge(super::operator_iam::router())
        .with_state(admin))
}

pub(super) fn service_credential(token_file: &Path) -> anyhow::Result<Arc<[u8]>> {
    let file = File::open(token_file)?;
    let metadata = file.metadata()?;
    anyhow::ensure!(
        metadata.is_file()
            && metadata.uid() == rustix::process::geteuid().as_raw()
            && metadata.mode() & 0o077 == 0,
        "operator token file must be private and owned by the service user"
    );
    let mut token = String::new();
    file.take(1025).read_to_string(&mut token)?;
    let token = token.trim_end_matches(['\r', '\n']);
    anyhow::ensure!(
        (32..=1024).contains(&token.len()) && token.bytes().all(|byte| byte.is_ascii_graphic()),
        "operator token must contain 32–1024 non-whitespace ASCII bytes"
    );
    Ok(Arc::from(format!("Bearer {token}").into_bytes()))
}

pub(super) async fn authorize<'a>(
    admin: &'a Admin,
    headers: &HeaderMap,
) -> Result<Option<IdentityBinding<'a>>, StatusCode> {
    if let Some(credential) = &admin.credential
        && headers
            .get(header::AUTHORIZATION)
            .is_some_and(|value| credential.ct_eq(value.as_bytes()).into())
    {
        return Ok(None);
    }
    let staff = admin.operator.as_ref().ok_or(StatusCode::UNAUTHORIZED)?;
    if super::operator_iam::managed(admin) {
        return super::operator_iam::check(admin, headers, "operator.console.read")
            .await
            .map(Some);
    }
    match staff.verified_staff(headers).await.map(|(actor, _)| actor) {
        Ok(actor) => {
            tracing::debug!(
                staff_issuer = actor.issuer(),
                staff = super::identity_organizations::masked(actor.subject()),
                "operator identity verified"
            );
            Ok(Some(actor))
        }
        Err(error) if error.code == FailureCode::Forbidden => {
            tracing::warn!("operator identity denied");
            Err(StatusCode::FORBIDDEN)
        }
        Err(error) if error.code == FailureCode::Unavailable => {
            Err(StatusCode::SERVICE_UNAVAILABLE)
        }
        Err(_) => Err(StatusCode::UNAUTHORIZED),
    }
}

async fn snapshot(State(admin): State<Admin>, headers: HeaderMap) -> Response {
    if let Err(status) = authorize(&admin, &headers).await {
        return reply(status, "operator authentication rejected");
    }
    match admin.settings.snapshot().await {
        Ok(snapshot) => document(snapshot),
        Err(_) => reply(StatusCode::SERVICE_UNAVAILABLE, "configuration unavailable"),
    }
}

async fn replace(
    State(admin): State<Admin>,
    headers: HeaderMap,
    Json(value): Json<Value>,
) -> Response {
    let staff = match authorize(&admin, &headers).await {
        Ok(staff) => staff,
        Err(status) => return reply(status, "operator authentication rejected"),
    };
    let Some(expected) = revision(&headers) else {
        return reply(
            StatusCode::PRECONDITION_REQUIRED,
            "send the current quoted revision in If-Match",
        );
    };
    let Ok(request_id) = super::accounts::request_id() else {
        return reply(StatusCode::SERVICE_UNAVAILABLE, "configuration unavailable");
    };
    match admin
        .settings
        .replace(expected, value, &request_id, staff)
        .await
    {
        Ok(snapshot) => document(snapshot),
        Err(SaveError::Invalid) => reply(StatusCode::BAD_REQUEST, "invalid managed configuration"),
        Err(SaveError::Stale) => reply(
            StatusCode::PRECONDITION_FAILED,
            "configuration revision changed",
        ),
        Err(SaveError::BoundPlacement) => reply(
            StatusCode::CONFLICT,
            "configuration would change an existing file area placement",
        ),
        Err(_) => {
            tracing::warn!(%request_id, "operator configuration write failed");
            reply(StatusCode::SERVICE_UNAVAILABLE, "configuration unavailable")
        }
    }
}

pub(super) fn revision(headers: &HeaderMap) -> Option<i64> {
    headers
        .get(header::IF_MATCH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            value
                .strip_prefix('"')?
                .strip_suffix('"')?
                .parse::<i64>()
                .ok()
        })
        .filter(|value| *value >= 0)
}

async fn plugin_catalog(State(admin): State<Admin>, headers: HeaderMap) -> Response {
    if let Err(status) = authorize(&admin, &headers).await {
        return reply(status, "operator authentication rejected");
    }
    let mut items = Vec::new();
    for plugin in admin.plugins.values() {
        let contract = &plugin.contract;
        let Some(title) = contract.settings_title() else {
            continue;
        };
        for instance in &plugin.instances {
            match admin
                .settings
                .plugin(contract.permission(), contract.manifest_sha256(), instance)
                .await
            {
                Ok(Some(_)) => items.push(json!({
                    "namespace": contract.namespace(), "instance": instance, "title": title,
                    "version": contract.version(), "manifestSha256": contract.manifest_sha256(),
                })),
                Ok(None) => {}
                Err(_) => {
                    return reply(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "plugin catalog unavailable",
                    );
                }
            }
        }
    }
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(if admin.control.is_some() {
            json!({"items":items,"controlPlane":true})
        } else {
            json!({"items":items})
        }),
    )
        .into_response()
}

fn plugin_target<'a>(
    admin: &'a Admin,
    path: &'a BTreeMap<String, String>,
) -> Option<(&'a ExtensionContract, &'a str, bool)> {
    let instance = path.get("instance")?.as_str();
    if let Some(namespace) = path.get("namespace") {
        let plugin = admin.plugins.get(namespace)?;
        plugin
            .instances
            .contains(instance)
            .then_some((&plugin.contract, instance, true))
    } else if admin.plugins.len() == 1 {
        Some((&admin.plugins.values().next()?.contract, instance, false))
    } else {
        None
    }
}

fn plugin_tag(plugin: &ExtensionContract, instance: &str, revision: i64, scoped: bool) -> String {
    if scoped {
        format!("\"{}:{instance}:{revision}\"", plugin.manifest_sha256())
    } else {
        format!("\"{revision}\"")
    }
}

fn plugin_versioned(
    plugin: &ExtensionContract,
    instance: &str,
    scoped: bool,
    revision: i64,
    document: impl serde::Serialize,
) -> Response {
    (
        [
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::ETAG, plugin_tag(plugin, instance, revision, scoped)),
        ],
        Json(document),
    )
        .into_response()
}

async fn plugin_snapshot(
    State(admin): State<Admin>,
    RoutePath(path): RoutePath<BTreeMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if let Err(status) = authorize(&admin, &headers).await {
        return reply(status, "operator authentication rejected");
    }
    let Some((plugin, instance, scoped)) = plugin_target(&admin, &path) else {
        return reply(StatusCode::NOT_FOUND, "plugin unavailable");
    };
    match admin
        .settings
        .plugin(plugin.permission(), plugin.manifest_sha256(), instance)
        .await
    {
        Ok(Some(saved)) => match plugin.reference() {
            Ok(contract) => plugin_versioned(
                plugin,
                instance,
                scoped,
                saved.revision,
                json!({
                    "contract": contract, "revision": saved.revision, "configuration": saved.configuration,
                }),
            ),
            Err(_) => reply(
                StatusCode::SERVICE_UNAVAILABLE,
                "plugin contract unavailable",
            ),
        },
        Ok(None) => reply(StatusCode::NOT_FOUND, "plugin unavailable"),
        Err(_) => reply(
            StatusCode::SERVICE_UNAVAILABLE,
            "plugin configuration unavailable",
        ),
    }
}

async fn plugin_replace(
    State(admin): State<Admin>,
    RoutePath(path): RoutePath<BTreeMap<String, String>>,
    headers: HeaderMap,
    Json(value): Json<Value>,
) -> Response {
    let staff = match authorize(&admin, &headers).await {
        Ok(staff) => staff,
        Err(status) => return reply(status, "operator authentication rejected"),
    };
    let Some((plugin, instance, scoped)) = plugin_target(&admin, &path) else {
        return reply(StatusCode::NOT_FOUND, "plugin unavailable");
    };
    let expected = if scoped {
        let mut tags = headers.get_all(header::IF_MATCH).iter();
        let Some(tag) = tags.next().and_then(|tag| tag.to_str().ok()) else {
            return reply(
                StatusCode::PRECONDITION_REQUIRED,
                "send the current quoted revision in If-Match",
            );
        };
        let revision = tag
            .strip_suffix('"')
            .and_then(|tag| tag.rsplit_once(':'))
            .and_then(|(_, revision)| revision.parse::<i64>().ok());
        match revision {
            Some(revision)
                if revision >= 0
                    && tags.next().is_none()
                    && tag == plugin_tag(plugin, instance, revision, true) =>
            {
                revision
            }
            _ => {
                return reply(
                    StatusCode::PRECONDITION_FAILED,
                    "plugin instance, approval or revision changed",
                );
            }
        }
    } else {
        let Some(expected) = revision(&headers) else {
            return reply(
                StatusCode::PRECONDITION_REQUIRED,
                "send the current quoted revision in If-Match",
            );
        };
        expected
    };
    let Ok(value) = plugin
        .configuration_message(&value)
        .and_then(|message| Ok(serde_json::to_value(message)?))
    else {
        return reply(
            StatusCode::BAD_REQUEST,
            "configuration does not match the pinned plugin descriptor",
        );
    };
    let Ok(request_id) = super::accounts::request_id() else {
        return reply(StatusCode::SERVICE_UNAVAILABLE, "configuration unavailable");
    };
    match admin
        .settings
        .update_plugin(
            (plugin.permission(), plugin.manifest_sha256(), instance),
            expected,
            value,
            &request_id,
            staff,
        )
        .await
    {
        Ok(saved) => plugin_versioned(plugin, instance, scoped, saved.revision, saved),
        Err(SaveError::Stale) => reply(
            StatusCode::PRECONDITION_FAILED,
            "plugin instance, approval or revision changed",
        ),
        Err(_) => reply(
            StatusCode::SERVICE_UNAVAILABLE,
            "plugin configuration unavailable",
        ),
    }
}

fn document(snapshot: Snapshot) -> Response {
    versioned(snapshot.revision, snapshot)
}

pub(super) fn versioned(revision: i64, document: impl serde::Serialize) -> Response {
    (
        [
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::ETAG, format!("\"{revision}\"")),
        ],
        Json(document),
    )
        .into_response()
}

/// Require a fresh MFA login of `staff` (see `OperatorIdentity::step_up`).
pub(super) async fn step_up(
    admin: &Admin,
    headers: &HeaderMap,
    staff: &IdentityBinding<'_>,
) -> Result<(), StatusCode> {
    let operator = admin.operator.as_ref().ok_or(StatusCode::FORBIDDEN)?;
    match operator.step_up(headers, staff.subject()).await {
        Ok(()) => Ok(()),
        Err(error) if error.code == FailureCode::Unavailable => {
            Err(StatusCode::SERVICE_UNAVAILABLE)
        }
        Err(_) => {
            tracing::warn!(
                staff_issuer = staff.issuer(),
                staff = super::identity_organizations::masked(staff.subject()),
                "operator step-up rejected"
            );
            Err(StatusCode::FORBIDDEN)
        }
    }
}

pub(super) fn reply(status: StatusCode, message: &'static str) -> Response {
    (
        status,
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "error":message })),
    )
        .into_response()
}
