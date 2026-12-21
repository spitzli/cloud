//! Typed private PluginControl RPCs adapt to the same staff, MFA, CAS,
//! dependency, replay and audit path as OperatorGateway.
use super::*;
use axum::extract::Request as HttpRequest;
use catalog::Release;
use tonic::{Request, Response as Reply, Status as Error, codegen::Service};
use wire::plugin_control::{
    self as pb,
    plugin_control_server::{PluginControl, PluginControlServer},
};

const SELECTOR: &str = "x-spitzli-installation-id";
const OPERATION: &str = "x-spitzli-operation-id";
type Rpc<T> = Result<Reply<T>, Error>;

#[derive(Clone)]
struct Client {
    admin: Admin,
    headers: HeaderMap,
}

fn rpc(status: Status) -> Error {
    match status {
        Status::UNAUTHORIZED => Error::unauthenticated("staff required"),
        DENY => Error::permission_denied("not authorized"),
        MISSING => Error::not_found("missing installation"),
        CONFLICT => Error::failed_precondition("state or approval changed"),
        DOWN => Error::unavailable("service unavailable"),
        _ => invalid(),
    }
}
fn invalid() -> Error {
    Error::invalid_argument("invalid plugin control request")
}
fn conflict() -> Error {
    rpc(CONFLICT)
}
fn one<'a>(h: &'a HeaderMap, key: &str) -> Result<Option<&'a str>, Error> {
    let mut values = h.get_all(key).iter();
    let first = values
        .next()
        .map(|x| x.to_str().map_err(|_| invalid()))
        .transpose()?;
    if values.next().is_some() {
        return Err(invalid());
    }
    Ok(first)
}
fn hex_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|v| v.is_ascii_digit() || matches!(v, b'a'..=b'f'))
}
fn operation(
    headers: &HeaderMap,
    embedded: Option<&str>,
    ctx: Option<wire::provider_common::RequestContext>,
) -> Result<String, Error> {
    let header = one(headers, OPERATION)?;
    let op = embedded
        .or(header)
        .filter(|v| hex_id(v))
        .ok_or_else(invalid)?;
    if header.is_some_and(|id| id != op) || ctx.is_some_and(|c| !hex_id(&c.request_id)) {
        return Err(invalid());
    }
    Ok(op.to_owned())
}
fn pin(r: &Release) -> Result<ReleaseRef, Error> {
    Ok(ReleaseRef {
        plugin_id: r.manifest.name.clone(),
        version: r.manifest.version.to_string(),
        manifest_sha256: hex::decode(&r.digest).map_err(|_| rpc(DOWN))?,
    })
}
fn scope(row: &Stored) -> Result<pb::Scope, Error> {
    row.scope.wire().map_err(|_| rpc(DOWN))
}
fn binding(row: &Stored, requested: Option<&pb::Scope>) -> Result<(), Error> {
    if requested != Some(&scope(row)?) {
        return Err(rpc(DENY));
    }
    Ok(())
}
fn release_for(
    c: &Catalog,
    scope: &pb::Scope,
    release: &ReleaseRef,
    selector: Option<&str>,
) -> Result<String, Error> {
    if selector.is_some_and(|id| wire::id::parse(id).is_none())
        || release.manifest_sha256.len() != 32
        || release.plugin_id.is_empty()
        || release.version.is_empty()
    {
        return Err(invalid());
    }
    let mut selected = None;
    for (id, approval) in &c.approvals {
        if selector.is_some_and(|v| v != id)
            || approval.scope.wire().map_err(|_| rpc(DOWN))? != *scope
        {
            continue;
        }
        for r in &approval.releases {
            if pin(r)? == *release && selected.replace(id.clone()).is_some() {
                return Err(conflict());
            }
        }
    }
    selected.ok_or_else(|| rpc(DENY))
}
fn installation(id: String, row: &Stored, r: &Release) -> Result<pb::PluginInstallation, Error> {
    let scope = Some(scope(row)?);
    let state = match row.state.as_str() {
        "disabled" => pb::InstallationState::Disabled,
        "active" => pb::InstallationState::Active,
        "uninstalled" => pb::InstallationState::Uninstalled,
        _ => return Err(conflict()),
    };
    let dependencies = row
        .dependencies
        .iter()
        .flat_map(|(name, ids)| {
            ids.iter().map(move |target| pb::DependencyBinding {
                requirement: name.clone(),
                installation_id: target.clone(),
            })
        })
        .collect();
    let grants = row
        .grants
        .iter()
        .map(|g| pb::CapabilityGrant {
            scope: scope.clone(),
            capability: g.clone(),
        })
        .collect();
    Ok(pb::PluginInstallation {
        installation_id: id,
        scope,
        release: Some(pin(r)?),
        state: state as i32,
        revision: row.revision.try_into().map_err(|_| rpc(DOWN))?,
        dependencies,
        grants,
    })
}
fn schema(r: &Release) -> Option<pb::ConfigurationSchema> {
    r.settings
        .descriptor
        .as_ref()
        .map(|d| pb::ConfigurationSchema {
            version: r.settings_version,
            descriptor_sha256: r.descriptor_digest.clone(),
            message_type: d.full_name().into(),
        })
}
fn configuration(id: String, row: &Stored, r: &Release) -> Result<pb::Configuration, Error> {
    if row.state == "uninstalled" {
        return Err(rpc(MISSING));
    }
    let shape =
        schema(r).ok_or_else(|| Error::failed_precondition("release has no typed settings"))?;
    let values = prost_types::Any {
        type_url: format!("type.googleapis.com/{}", shape.message_type),
        value: r.settings.encode(&row.settings).map_err(|_| conflict())?,
    };
    let secrets = row
        .secrets
        .iter()
        .map(|(slot, id)| pb::SecretBinding {
            slot: slot.clone(),
            binding_id: id.clone(),
        })
        .collect();
    Ok(pb::Configuration {
        installation_id: id,
        scope: Some(scope(row)?),
        revision: row.revision.try_into().map_err(|_| rpc(DOWN))?,
        settings: Some(pb::ConfigurationValues {
            schema: Some(shape),
            values: Some(values),
            secrets,
        }),
    })
}

fn decode_values(
    shape: &catalog::Shape,
    expected: &pb::ConfigurationSchema,
    value: pb::ConfigurationValues,
) -> Result<(Value, BTreeMap<String, String>), Error> {
    if value.schema.as_ref() != Some(expected) {
        return Err(conflict());
    }
    let any = value.values.ok_or_else(invalid)?;
    if any.type_url != format!("type.googleapis.com/{}", expected.message_type)
        || any.value.len() > 65536
    {
        return Err(invalid());
    }
    let desc = shape.descriptor.clone().ok_or_else(invalid)?;
    let msg = DynamicMessage::decode(desc.clone(), any.value.as_slice()).map_err(|_| invalid())?;
    let json = serde_json::to_value(&msg).map_err(|_| invalid())?;
    // Unknown fields, including nested fields, must not vanish on storage.
    let encoded = shape.encode(&json).map_err(|_| invalid())?;
    if DynamicMessage::decode(desc, encoded.as_slice()).map_err(|_| invalid())? != msg {
        return Err(invalid());
    }
    let mut aliases = BTreeMap::new();
    for secret in value.secrets {
        if secret.slot.is_empty()
            || secret.binding_id.is_empty()
            || aliases.insert(secret.slot, secret.binding_id).is_some()
        {
            return Err(invalid());
        }
    }
    Ok((json, aliases))
}
fn replacement(
    row: &Stored,
    r: &Release,
    expected: u64,
    value: pb::ConfigurationReplacement,
) -> Result<(Value, BTreeMap<String, String>), Error> {
    binding(row, value.scope.as_ref())?;
    if value.expected_revision != expected || expected == 0 || expected > i64::MAX as u64 {
        return Err(conflict());
    }
    let schema = schema(r).ok_or_else(conflict)?;
    decode_values(&r.settings, &schema, value.settings.ok_or_else(invalid)?)
}
impl Client {
    async fn authorized(&self) -> Result<&Catalog, Error> {
        staff(&self.admin, &self.headers).await.map_err(rpc)?;
        self.admin.control.as_deref().ok_or_else(|| rpc(MISSING))
    }
    async fn current(&self, id: &str) -> Result<(Stored, &Release), Error> {
        let c = self.authorized().await?;
        if wire::id::parse(id).is_none() || one(&self.headers, SELECTOR)?.is_some_and(|s| s != id) {
            return Err(invalid());
        }
        let snapshot = Snapshot::read(&self.admin).await.map_err(rpc)?;
        let row = snapshot.installations.get(id).ok_or_else(|| rpc(MISSING))?;
        Ok((row.clone(), c.release(id, row).map_err(rpc)?))
    }
    async fn apply(
        &self,
        id: &str,
        method: &str,
        body: Value,
    ) -> Result<(Stored, &Release), Error> {
        let result = dispatch(&self.admin, &self.headers, id, method, body)
            .await
            .map_err(rpc)?;
        let (row, r) = self.current(id).await?;
        // Do not report a concurrent newer revision as this operation's result.
        if result["revision"] != row.revision {
            return Err(Error::aborted(
                "installation changed after operation; read current revision",
            ));
        }
        Ok((row, r))
    }
}
#[tonic::async_trait]
impl PluginControl for Client {
    async fn read_installation(
        &self,
        r: Request<pb::ReadInstallationRequest>,
    ) -> Rpc<pb::PluginInstallation> {
        let id = r.into_inner().installation_id;
        let (row, release) = self.current(&id).await?;
        Ok(Reply::new(installation(id, &row, release)?))
    }
    async fn read_configuration(
        &self,
        r: Request<pb::ReadConfigurationRequest>,
    ) -> Rpc<pb::Configuration> {
        let data = r.into_inner();
        let (row, release) = self.current(&data.installation_id).await?;
        binding(&row, data.scope.as_ref())?;
        Ok(Reply::new(configuration(
            data.installation_id,
            &row,
            release,
        )?))
    }
    async fn install(&self, r: Request<pb::InstallPluginRequest>) -> Rpc<pb::PluginInstallation> {
        let c = self.authorized().await?;
        let data = r.into_inner();
        let release = data.release.ok_or_else(invalid)?;
        let op = operation(&self.headers, Some(&data.idempotency_key), data.context)?;
        let scope = data
            .scope
            .filter(|s| s.target.is_some())
            .ok_or_else(invalid)?;
        let id = release_for(c, &scope, &release, one(&self.headers, SELECTOR)?)?;
        let result = dispatch(
            &self.admin,
            &self.headers,
            &id,
            "install",
            json!({
            "operationId":op,"revision":0,"digest":hex::encode(&release.manifest_sha256)
            }),
        )
        .await
        .map_err(rpc)?;
        if result["revision"] != 1 {
            return Err(conflict());
        }
        // Install always initializes the approved release disabled at revision 1,
        // even if an idempotent retry arrives after subsequent changes.
        Ok(Reply::new(pb::PluginInstallation {
            installation_id: id,
            scope: Some(scope),
            release: Some(release),
            state: pb::InstallationState::Disabled as i32,
            revision: 1,
            ..Default::default()
        }))
    }
    async fn change_installation(
        &self,
        r: Request<pb::ChangeInstallationRequest>,
    ) -> Rpc<pb::PluginInstallation> {
        use pb::change_installation_request::Change;
        let data = r.into_inner();
        let id = data.installation_id;
        let (row, source) = self.current(&id).await?;
        let op = operation(&self.headers, None, data.context)?;
        let revision = data.expected_revision;
        if revision == 0 || revision > i64::MAX as u64 {
            return Err(invalid());
        }
        let mut body = json!({"operationId":op,"revision":revision});
        let method = match data.change.ok_or_else(invalid)? {
            Change::Disable(_) => "disable",
            Change::Uninstall(_) => "uninstall",
            Change::Activate(a) => {
                let mut grants = Vec::new();
                for g in a.grants {
                    binding(&row, g.scope.as_ref())?;
                    grants.push(g.capability)
                }
                body["grants"] = json!(grants);
                "activate"
            }
            Change::ReplaceDependencies(d) => {
                let mut deps = BTreeMap::<String, Vec<String>>::new();
                for b in d.bindings {
                    if b.requirement.is_empty() || wire::id::parse(&b.installation_id).is_none() {
                        return Err(invalid());
                    }
                    deps.entry(b.requirement)
                        .or_default()
                        .push(b.installation_id);
                }
                body["dependencies"] = json!(deps);
                "bind"
            }
            Change::ChangeRelease(change) => {
                let dest = change.destination.ok_or_else(invalid)?;
                let c = self.admin.control.as_ref().ok_or_else(|| rpc(MISSING))?;
                if dest.plugin_id != row.plugin {
                    return Err(rpc(DENY));
                }
                release_for(c, &scope(&row)?, &dest, Some(&id))?;
                let digest = hex::encode(&dest.manifest_sha256);
                let destination = c.approvals[&id]
                    .releases
                    .iter()
                    .find(|r| r.digest == digest)
                    .ok_or_else(conflict)?;
                let mut replacements = change.migration.unwrap_or_default().replacements;
                let (settings, secrets) = match replacements.len() {
                    0 if schema(source) == schema(destination) => {
                        (row.settings.clone(), row.secrets.clone())
                    }
                    1 => replacement(&row, destination, revision, replacements.remove(0))?,
                    _ => return Err(conflict()),
                };
                body["settings"] = settings;
                body["secrets"] = json!(secrets);
                body["digest"] = json!(digest);
                "upgrade"
            }
        };
        let (row, release) = self.apply(&id, method, body).await?;
        Ok(Reply::new(installation(id, &row, release)?))
    }
    async fn replace_configuration(
        &self,
        r: Request<pb::ReplaceConfigurationRequest>,
    ) -> Rpc<pb::Configuration> {
        let data = r.into_inner();
        let id = data.installation_id;
        let (row, release) = self.current(&id).await?;
        let op = operation(&self.headers, None, data.context)?;
        let next = data.replacement.ok_or_else(invalid)?;
        let revision = next.expected_revision;
        let (settings, secrets) = replacement(&row, release, revision, next)?;
        let (row, release) = self
            .apply(
                &id,
                "configure",
                json!({"operationId":op,"revision":revision,"settings":settings,"secrets":secrets}),
            )
            .await?;
        Ok(Reply::new(configuration(id, &row, release)?))
    }
}
pub(super) async fn grpc(State(admin): State<Admin>, req: HttpRequest) -> Response {
    if req.version() != axum::http::Version::HTTP_2
        || !req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| {
                matches!(
                    s.split(';').next().map(str::trim),
                    Some("application/grpc" | "application/grpc+proto")
                )
            })
    {
        return Status::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let service = Client {
        headers: req.headers().clone(),
        admin,
    };
    let Ok(response) = PluginControlServer::new(service)
        .max_decoding_message_size(131072)
        .call(req)
        .await;
    response.into_response()
}
