use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::Read as _,
    os::unix::fs::MetadataExt as _,
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{Context as _, ensure};
use provider::identity::{CONTRACT, Provider, Remote};
use serde::Deserialize;
use server::{
    identity::IdentityBinding,
    identity_management::IdentityManagement,
    plugin_registry::{
        DependencyTargets, PluginInstallation, PluginKind, PluginManifest,
        validate_selected_dependencies,
    },
    transport::identity_organizations::ExternalOrganizationConnector,
};
use url::Url;
use wire::identity::{Capabilities, DescribeRequest};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Installation {
    pub(crate) manifest: PathBuf,
    endpoint: String,
    issuer: String,
    token_file: PathBuf,
    #[serde(default)]
    dependencies: BTreeMap<String, DependencyTargets>,
}

impl Installation {
    pub fn resolve_paths(&mut self, root: &Path) {
        self.manifest = root.join(&self.manifest);
        self.token_file = root.join(&self.token_file);
    }
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub login: Option<String>,
    administration: Option<StaffBinding>,
    organizations: Option<OrganizationBinding>,
}

impl Selection {
    pub fn operator_plugins(&self) -> impl Iterator<Item = &str> {
        self.administration
            .iter()
            .map(|binding| binding.plugin.as_str())
            .chain(
                self.organizations
                    .iter()
                    .map(|binding| binding.plugin.as_str()),
            )
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StaffBinding {
    plugin: String,
    subjects: BTreeSet<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OrganizationBinding {
    plugin: String,
    subjects: BTreeSet<String>,
    organization_ids: Option<BTreeSet<String>>,
    #[serde(default)]
    allow_provisioning: bool,
    #[serde(default)]
    allow_account_invitations: bool,
    #[serde(default)]
    allow_organization_archive: bool,
}

pub fn configured_issuer(
    installations: &BTreeMap<String, Installation>,
    selection: &Selection,
) -> anyhow::Result<Option<String>> {
    let selected = selection
        .login
        .as_ref()
        .map(|id| {
            installations
                .get(id)
                .with_context(|| format!("identity plugin {id:?} is unavailable"))
        })
        .transpose()?;
    let issuer = match (selected, std::env::var("CLOUD_ISSUER")) {
        (Some(plugin), Ok(issuer)) => {
            ensure!(
                plugin.issuer == issuer,
                "identity plugin issuer differs from CLOUD_ISSUER"
            );
            Some(issuer)
        }
        (Some(plugin), Err(std::env::VarError::NotPresent)) => Some(plugin.issuer.clone()),
        (None, Ok(issuer)) => Some(issuer),
        (None, Err(std::env::VarError::NotPresent)) => None,
        (_, Err(error)) => return Err(error.into()),
    };
    if let Some(value) = &issuer {
        spitzli_domain::identity::validate_issuer(value)?;
    }
    Ok(issuer)
}

struct Live {
    remote: Arc<dyn Provider>,
    issuer: String,
    capabilities: Capabilities,
}

#[derive(Default)]
pub struct Registry(BTreeMap<String, Live>);

impl Registry {
    pub async fn open<'a>(
        configs: &'a BTreeMap<String, Installation>,
        selected: impl IntoIterator<Item = &'a str>,
    ) -> anyhow::Result<Self> {
        ensure!(
            configs.len() <= 16,
            "too many identity plugin installations"
        );
        let mut live = BTreeMap::new();
        let mut installations = BTreeMap::new();
        let selected: Vec<_> = selected.into_iter().collect();
        let mut pending = selected.clone();
        while let Some(id) = pending.pop() {
            if live.contains_key(id) {
                continue;
            }
            ensure!(name(id), "invalid identity plugin installation ID");
            let (id, settings) = configs.get_key_value(id).with_context(|| {
                format!("required identity plugin installation {id:?} is unavailable")
            })?;
            let manifest = read_manifest(&settings.manifest)
                .with_context(|| format!("load manifest for identity plugin {id:?}"))?;
            ensure!(
                name(&manifest.name),
                "invalid identity plugin manifest for {id:?}"
            );
            let manifest = manifest.bind_only(PluginKind::Identity)?;
            IdentityBinding::new(&settings.issuer, "provider-verifier")?;
            let token = credential(&settings.token_file)
                .with_context(|| format!("load transport credential for identity plugin {id:?}"))?;
            let remote = Remote::new(settings.endpoint.clone(), &token)
                .with_context(|| format!("configure identity plugin {id:?}"))?;
            let description = remote
                .describe()
                .await
                .with_context(|| format!("describe identity plugin {id:?}"))?;
            ensure!(
                description.contract == CONTRACT
                    && description.name == manifest.name
                    && description.oidc_issuer == settings.issuer,
                "identity plugin {id:?} did not match its contract, manifest name or configured issuer"
            );
            let capabilities = description
                .capabilities
                .context("identity plugin provided no capabilities")?;
            let entry = PluginInstallation {
                manifest,
                capabilities: advertised(&capabilities),
                bindings: settings.dependencies.clone(),
            };
            for requirement in &entry.manifest.requires {
                for target in entry.dependencies(requirement)? {
                    let (dependency, _) = configs.get_key_value(target).with_context(|| {
                        format!(
                            "identity plugin {id:?} requires unavailable installation {target:?}"
                        )
                    })?;
                    pending.push(dependency.as_str());
                }
            }
            installations.insert(id.clone(), entry);
            live.insert(
                id.clone(),
                Live {
                    remote: Arc::new(remote),
                    issuer: settings.issuer.clone(),
                    capabilities,
                },
            );
        }
        validate_selected_dependencies(&installations, selected)?;
        Ok(Self(live))
    }

    fn provider(&self, id: &str) -> anyhow::Result<&Live> {
        self.0
            .get(id)
            .with_context(|| format!("identity plugin {id:?} is unavailable"))
    }

    pub fn check_login(&self, config: &Selection) -> anyhow::Result<()> {
        if let Some(id) = config.login.as_deref() {
            let login = self.provider(id)?;
            ensure!(
                login.capabilities.authentication,
                "identity plugin {id:?} has no authentication capability"
            );
        }
        Ok(())
    }

    pub fn administration(&self, config: &Selection) -> anyhow::Result<Option<IdentityManagement>> {
        config
            .administration
            .as_ref()
            .map(|binding| {
                let provider = self.provider(&binding.plugin)?;
                ensure!(
                    provider.capabilities.administration,
                    "selected identity plugin has no administration capability"
                );
                IdentityManagement::new(
                    provider.remote.clone(),
                    Url::parse(&provider.issuer)?.to_string(),
                    binding.subjects.clone(),
                )
            })
            .transpose()
    }

    pub async fn organizations(
        &self,
        config: &Selection,
    ) -> anyhow::Result<Option<ExternalOrganizationConnector>> {
        let Some(binding) = config.organizations.as_ref() else {
            return Ok(None);
        };
        let provider = self.provider(&binding.plugin)?;
        let connector = ExternalOrganizationConnector::new(
            provider.remote.clone(),
            provider.capabilities,
            binding.plugin.clone(),
            &provider.issuer,
            binding.subjects.clone(),
            binding.organization_ids.clone(),
            binding.allow_provisioning,
        )?;
        let connector = if binding.allow_account_invitations {
            provider
                .remote
                .check_organization_account_invitations(DescribeRequest {})
                .await
                .context(
                    "selected identity organization provider does not enable account invitations",
                )?;
            connector.with_account_invitations()?
        } else {
            connector
        };
        let connector = if binding.allow_organization_archive {
            connector.with_organization_archive()?
        } else {
            connector
        };
        Ok(Some(connector))
    }
}

fn name(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_'))
}

fn advertised(capabilities: &Capabilities) -> BTreeSet<String> {
    [
        ("oidc", capabilities.authentication),
        ("administration", capabilities.administration),
        ("organizations", capabilities.organizations),
        (
            "organization_provisioning",
            capabilities.organization_provisioning,
        ),
        ("directory_accounts", capabilities.directory_accounts),
        ("directory_members", capabilities.directory_members),
        ("directory_groups", capabilities.directory_groups),
        (
            "directory_group_members",
            capabilities.directory_group_members,
        ),
    ]
    .into_iter()
    .filter(|(_, enabled)| *enabled)
    .map(|(name, _)| name.into())
    .collect()
}

fn read_manifest(path: &Path) -> anyhow::Result<PluginManifest> {
    let mut bytes = Vec::new();
    File::open(path)?.take(65_537).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 65_536, "plugin manifest exceeds 64 KiB");
    yaml_serde::from_slice(&bytes)
        .map_err(|error| anyhow::anyhow!("invalid plugin YAML at {:?}", error.location()))
}

pub(crate) fn credential(path: &Path) -> anyhow::Result<String> {
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file()
            && metadata.uid() == rustix::process::geteuid().as_raw()
            && metadata.mode() & 0o077 == 0,
        "plugin transport credential file must be private and owned by the service user"
    );
    let mut token = String::new();
    file.take(1027).read_to_string(&mut token)?;
    let trimmed = token.trim_end_matches(['\r', '\n']).len();
    token.truncate(trimmed);
    ensure!(token.len() <= 1024, "plugin credential exceeds 1 KiB");
    Ok(token)
}

/// Construct the deployment-selected identity adapter at the executable boundary.
#[cfg(feature = "zitadel")]
pub fn embedded_management(
    config: zitadel_identity_provider::management::ManagementConfig,
) -> anyhow::Result<IdentityManagement> {
    let management = zitadel_identity_provider::management::IdentityManagement::open(config)?;
    bind_management(management)
}
#[cfg(feature = "zitadel")]
pub(crate) fn bind_management(
    management: zitadel_identity_provider::management::IdentityManagement,
) -> anyhow::Result<IdentityManagement> {
    let delegated = management.needs_staff().then(|| management.clone());
    let provider_key = management.provider_key().to_owned();
    let subjects = management.subjects().clone();
    let issuer = management
        .origin()
        .as_str()
        .trim_end_matches('/')
        .to_owned();
    let provider = Arc::new(zitadel_identity_provider::Zitadel::new(
        issuer,
        false,
        Some(management),
        None,
    )?);
    let mut binding = IdentityManagement::new(provider, provider_key, subjects)?;
    if let Some(adapter) = delegated {
        binding.bind_staff(move |issuer, auth| bind_management(adapter.for_staff(issuer, auth)?));
    }
    Ok(binding)
}
