use crate::domain::Project;
use crate::domain::Result;
use crate::identity::Actor;
use crate::identity::IdentityBinding;

pub struct ExtensionBinding<'a> {
    pub action: &'a str,
    pub manifest_sha256: &'a str,
}

#[derive(Clone, Copy)]
pub struct ProviderBinding<'a> {
    pub instance: &'a str,
    pub endpoint: &'a str,
}

pub enum ProviderState {
    Active,
    Draining,
    Disabled,
}

pub enum ExtensionChange<'a> {
    Install(ProviderBinding<'a>),
    AddProvider(ProviderBinding<'a>),
    Provider(ProviderBinding<'a>, ProviderState),
    RemoveProvider(ProviderBinding<'a>),
    Upgrade {
        previous_sha256: &'a str,
    },
    RetireRevision,
    RestoreRevision,
    ProjectIam {
        project: Project,
        enabled: bool,
    },
    Grant {
        project: Project,
        identity: IdentityBinding<'a>,
        enabled: bool,
    },
}

#[async_trait::async_trait]
pub trait ExtensionStore: Send + Sync {
    async fn discover_extension(
        &self,
        actor: &Actor,
        binding: ExtensionBinding<'_>,
        providers: Option<&[ProviderBinding<'_>]>,
    ) -> Result<bool>;
    async fn reauthorize_extension(
        &self,
        actor: &Actor,
        project: Project,
        binding: ExtensionBinding<'_>,
    ) -> Result<()>;
    async fn authorize_extension(
        &self,
        actor: &Actor,
        project: Project,
        binding: ExtensionBinding<'_>,
        providers: &[ProviderBinding<'_>],
        has_configuration: bool,
    ) -> Result<(usize, Option<super::installation_config::PluginSnapshot>)>;
}
