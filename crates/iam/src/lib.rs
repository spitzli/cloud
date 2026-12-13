//! Built-in project roles and fail-closed Cedar evaluation.

mod catalog;

use catalog::{CATALOG, PermissionKind};
pub use catalog::{CATALOG_JSON, known_role, workspace_permissions, workspace_role_id};
use cedar_policy::{
    Authorizer, Context, Decision, Entities, EntityUid, PolicySet, Request, RestrictedExpression,
};
use std::fmt::Write as _;

pub const APP_DEPLOY: &str = "apps.deploy";
pub const APP_LOGS_READ: &str = "apps.logs.read";
pub const BUILD_LOGS_READ: &str = "builds.logs.read";

const EXTENSION_POLICY: &str = r#"
permit (principal, action, resource) when { context.approvedProjectGrant };
"#;

fn actions(ids: impl IntoIterator<Item = impl AsRef<str>>) -> String {
    ids.into_iter()
        .map(|id| format!(r#"Action::"{}""#, id.as_ref()))
        .collect::<Vec<_>>()
        .join(", ")
}

pub struct Evaluator {
    built_in: PolicySet,
    extension: PolicySet,
    logs: PolicySet,
}

impl Evaluator {
    pub fn new() -> anyhow::Result<Self> {
        CATALOG.validate()?;
        let workspace_actions = actions(CATALOG.actions(PermissionKind::Workspace));
        let log_actions = actions(CATALOG.actions(PermissionKind::Log));
        let mut built_in = format!(
            "permit (principal, action in [{workspace_actions}], resource is Project)
              when {{ context.approvedCustomRole }};"
        );
        for role in &CATALOG.roles {
            let actions = actions(&role.permissions);
            writeln!(
                built_in,
                r#"permit (principal, action in [{actions}], resource is Project)
                   when {{ context.roles.contains("{}") }};"#,
                role.id
            )?;
        }
        Ok(Self {
            built_in: built_in.parse().map_err(Box::new)?,
            extension: EXTENSION_POLICY.parse().map_err(Box::new)?,
            logs: format!(
                "permit (principal, action in [{log_actions}], resource is App)
                  when {{ context.approvedAppGrant }};"
            )
            .parse()
            .map_err(Box::new)?,
        })
    }

    pub fn allows_workspace(
        &self,
        principal: i64,
        action: &str,
        project: i64,
        roles: &[&str],
        custom_granted: bool,
    ) -> bool {
        let roles = RestrictedExpression::new_set(
            roles
                .iter()
                .map(|role| RestrictedExpression::new_string((*role).to_owned())),
        );
        Self::evaluate(
            &self.built_in,
            principal,
            action,
            ("Project", project),
            [
                ("roles", roles),
                (
                    "approvedCustomRole",
                    RestrictedExpression::new_bool(custom_granted),
                ),
            ],
        )
    }

    /// The caller resolves the approved action and the exact project grant in Core storage.
    pub fn allows_extension(
        &self,
        principal: i64,
        action: &str,
        project: i64,
        approved_project_grant: bool,
    ) -> bool {
        Self::evaluate(
            &self.extension,
            principal,
            action,
            ("Project", project),
            [(
                "approvedProjectGrant",
                RestrictedExpression::new_bool(approved_project_grant),
            )],
        )
    }

    pub fn allows_logs(&self, principal: i64, app: i64, granted: bool) -> bool {
        self.allows_app_logs(principal, APP_LOGS_READ, app, granted)
    }

    pub fn allows_build_logs(&self, principal: i64, app: i64, granted: bool) -> bool {
        self.allows_app_logs(principal, BUILD_LOGS_READ, app, granted)
    }

    fn allows_app_logs(&self, principal: i64, action: &str, app: i64, granted: bool) -> bool {
        Self::evaluate(
            &self.logs,
            principal,
            action,
            ("App", app),
            [("approvedAppGrant", RestrictedExpression::new_bool(granted))],
        )
    }

    fn evaluate(
        policies: &PolicySet,
        principal: i64,
        action: &str,
        (kind, resource): (&str, i64),
        attributes: impl IntoIterator<Item = (&'static str, RestrictedExpression)>,
    ) -> bool {
        let request = (|| {
            let uid = |kind, id| EntityUid::from_type_name_and_id(kind, id);
            let principal = uid(
                "Principal".parse().ok()?,
                principal.to_string().parse().ok()?,
            );
            let action = uid("Action".parse().ok()?, action.parse().ok()?);
            let resource = uid(kind.parse().ok()?, resource.to_string().parse().ok()?);
            let context = Context::from_pairs(
                attributes
                    .into_iter()
                    .map(|(key, value)| (key.into(), value)),
            )
            .ok()?;
            Request::new(principal, action, resource, context, None).ok()
        })();
        let Some(request) = request else {
            return false;
        };
        let response = Authorizer::new().is_authorized(&request, policies, &Entities::empty());
        response.decision() == Decision::Allow && response.diagnostics().errors().next().is_none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allows(
        policy: &Evaluator,
        principal: i64,
        action: &str,
        project: i64,
        roles: &[&str],
    ) -> bool {
        policy.allows_workspace(principal, action, project, roles, false)
    }

    #[test]
    fn workspace_roles_grant_only_registered_actions() {
        let policy = Evaluator::new().unwrap();
        assert!(allows(&policy, 42, "apps.read", 43, &["operator"]));
        assert!(allows(&policy, 42, "apps.update", 43, &["operator"]));
        assert!(!allows(&policy, 42, "apps.delete", 43, &["operator"]));
        assert!(allows(&policy, 42, APP_DEPLOY, 43, &["operator"]));
        assert!(allows(&policy, 42, APP_DEPLOY, 43, &["deployer"]));
        assert!(allows(&policy, 42, APP_DEPLOY, 43, &["owner"]));
        assert!(!allows(&policy, 42, APP_DEPLOY, 43, &["viewer"]));
        assert!(allows(&policy, 42, APP_DEPLOY, 43, &["project.deployer"]));
        assert!(!allows(
            &policy,
            42,
            "apps.update",
            43,
            &["project.deployer"]
        ));
        assert!(!allows(&policy, 42, "apps.read", 43, &["unknown"]));
        assert!(policy.allows_workspace(42, "apps.create", 43, &[], true));
        assert!(!policy.allows_workspace(42, APP_LOGS_READ, 43, &[], true));
    }

    #[test]
    fn roles_are_explicit_and_unknown_plugin_actions_default_to_deny() {
        let policy = Evaluator::new().unwrap();
        let principal = 42;
        let project = 43;
        assert!(allows(
            &policy,
            principal,
            "apps.read",
            project,
            &["viewer"]
        ));
        assert!(!allows(
            &policy,
            principal,
            "apps.create",
            project,
            &["viewer"]
        ));
        assert!(allows(
            &policy,
            principal,
            "apps.create",
            project,
            &["deployer"]
        ));
        assert!(!allows(
            &policy,
            principal,
            "example.plugin.v1.run",
            project,
            &["deployer"]
        ));
        assert!(!allows(&policy, principal, "apps.read", project, &[]));
        assert!(!allows(
            &policy,
            principal,
            APP_LOGS_READ,
            project,
            &["viewer", "deployer"]
        ));
        assert!(!policy.allows_logs(principal, 44, false));
        assert!(policy.allows_logs(principal, 44, true));
        assert!(!policy.allows_extension(principal, "example.plugin.v1.run", project, false));
        assert!(policy.allows_extension(principal, "example.plugin.v1.run", project, true));
    }

    #[test]
    fn cedar_errors_deny_even_when_another_policy_permits() {
        let policy = Evaluator {
            built_in: r#"permit(principal, action, resource);
               permit(principal, action, resource) when { context.missing };"#
                .parse()
                .unwrap(),
            extension: EXTENSION_POLICY.parse().unwrap(),
            logs: PolicySet::new(),
        };
        assert!(!allows(&policy, 42, "apps.read", 43, &["viewer"]));
    }
}
