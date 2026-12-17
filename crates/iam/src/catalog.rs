//! Release-owned built-in permissions and roles. The schema migration embeds
//! the same v1 document; v2 (instance permissions) is added by migration 0062, v3 (instances.viewer.open) by 0066.
//! Add future revisions as new files and migrations.

use std::{collections::BTreeSet, sync::LazyLock};

use serde::Deserialize;

pub const CATALOG_JSON: &str = include_str!("../catalog/v3.json");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Catalog {
    pub permissions: Vec<Permission>,
    pub roles: Vec<Role>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Permission {
    pub id: String,
    pub kind: PermissionKind,
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PermissionKind {
    Workspace,
    Log,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Role {
    pub id: String,
    pub title: String,
    pub scope: RoleScope,
    pub permissions: Vec<String>,
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RoleScope {
    Workspace,
    Project,
}

pub(crate) static CATALOG: LazyLock<Catalog> =
    LazyLock::new(|| serde_json::from_str(CATALOG_JSON).expect("invalid release IAM catalog"));

impl Catalog {
    pub fn actions(&self, kind: PermissionKind) -> impl Iterator<Item = &str> {
        self.permissions
            .iter()
            .filter(move |permission| permission.kind == kind)
            .map(|permission| permission.id.as_str())
    }

    pub fn validate(&self) -> anyhow::Result<()> {
        let mut actions = BTreeSet::new();
        for action in &self.permissions {
            anyhow::ensure!(
                valid_id(&action.id) && actions.insert(action.id.as_str()),
                "duplicate or invalid IAM permission ID"
            );
        }
        let workspace: BTreeSet<_> = self.actions(PermissionKind::Workspace).collect();
        anyhow::ensure!(!workspace.is_empty(), "missing workspace permissions");
        anyhow::ensure!(
            self.actions(PermissionKind::Log).next().is_some(),
            "missing log permissions"
        );
        let mut role_ids = BTreeSet::new();
        for role in &self.roles {
            anyhow::ensure!(
                valid_id(&role.id) && role_ids.insert(role.id.as_str()) && !role.title.is_empty(),
                "invalid or duplicate IAM role"
            );
            let granted: BTreeSet<_> = role.permissions.iter().map(String::as_str).collect();
            anyhow::ensure!(
                !granted.is_empty()
                    && granted.len() == role.permissions.len()
                    && granted.is_subset(&workspace),
                "role {} has invalid permissions",
                role.id
            );
        }
        Ok(())
    }
}

fn valid_id(id: &str) -> bool {
    id.split('.').all(|segment| {
        segment
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_lowercase)
            && segment
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    })
}

pub fn workspace_role_id(id: &str) -> Option<&'static str> {
    CATALOG
        .roles
        .iter()
        .find(|role| role.scope == RoleScope::Workspace && role.id == id)
        .map(|role| role.id.as_str())
}

pub fn workspace_permissions() -> impl Iterator<Item = &'static str> {
    CATALOG.actions(PermissionKind::Workspace)
}

pub fn known_role(id: &str) -> bool {
    CATALOG.roles.iter().any(|role| role.id == id)
}
