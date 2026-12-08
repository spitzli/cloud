//! Built-in project roles and fail-closed Cedar evaluation.

use cedar_policy::{Authorizer, Context, Decision, Entities, EntityUid, PolicySet, Request};

const POLICY: &str = r#"
permit (principal, action in [Action::"apps.read", Action::"apps.create", Action::"apps.update", Action::"apps.delete", Action::"apps.deploy"], resource)
    when { context.approvedPermission };
"#;
pub const WORKSPACE_PERMISSIONS: &[&str] = &[
    "apps.read",
    "apps.create",
    "apps.update",
    "apps.delete",
    APP_DEPLOY,
];
pub const APP_DEPLOY: &str = "apps.deploy";
pub const APP_LOGS_READ: &str = "apps.logs.read";
pub const BUILD_LOGS_READ: &str = "builds.logs.read";
const LOG_POLICY: &str = r#"
permit (principal, action in [Action::"apps.logs.read", Action::"builds.logs.read"], resource is App)
    when { context.approvedAppGrant };
"#;
const EXTENSION_POLICY: &str = r#"
permit (principal, action, resource) when { context.approvedProjectGrant };
"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Viewer,
    Operator,
    Deployer,
    Owner,
}

impl Role {
    pub const PREDEFINED: [Self; 4] = [Self::Viewer, Self::Operator, Self::Deployer, Self::Owner];

    pub fn from_database(value: &str) -> Option<Self> {
        match value {
            "viewer" => Some(Self::Viewer),
            "operator" => Some(Self::Operator),
            "deployer" => Some(Self::Deployer),
            "owner" => Some(Self::Owner),
            _ => None,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Viewer => "viewer",
            Self::Operator => "operator",
            Self::Deployer => "deployer",
            Self::Owner => "owner",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::Viewer => "Reader",
            Self::Operator => "Writer",
            Self::Deployer => "Admin",
            Self::Owner => "Owner",
        }
    }

    pub fn permissions(self) -> &'static [&'static str] {
        match self {
            Self::Viewer => &["apps.read"],
            Self::Operator => &["apps.read", "apps.update", APP_DEPLOY],
            Self::Deployer | Self::Owner => WORKSPACE_PERMISSIONS,
        }
    }
}

pub struct Evaluator {
    built_in: PolicySet,
    extension: PolicySet,
    logs: PolicySet,
}

impl Evaluator {
    pub fn new() -> Result<Self, Box<cedar_policy::ParseErrors>> {
        Ok(Self {
            built_in: POLICY.parse().map_err(Box::new)?,
            extension: EXTENSION_POLICY.parse().map_err(Box::new)?,
            logs: LOG_POLICY.parse().map_err(Box::new)?,
        })
    }

    pub fn allows(&self, principal: i64, action: &str, project: i64, roles: &[Role]) -> bool {
        self.allows_workspace(principal, action, project, roles, false)
    }

    pub fn allows_workspace(
        &self,
        principal: i64,
        action: &str,
        project: i64,
        roles: &[Role],
        custom_granted: bool,
    ) -> bool {
        let approved = custom_granted
            || roles
                .iter()
                .any(|role| role.permissions().contains(&action));
        Self::evaluate(
            &self.built_in,
            principal,
            action,
            ("Project", project),
            [("approvedPermission", approved)],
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
            [("approvedProjectGrant", approved_project_grant)],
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
            [("approvedAppGrant", granted)],
        )
    }

    fn evaluate(
        policies: &PolicySet,
        principal: i64,
        action: &str,
        (kind, resource): (&str, i64),
        attributes: impl IntoIterator<Item = (&'static str, bool)>,
    ) -> bool {
        let request = (|| {
            let uid = |kind, id| EntityUid::from_type_name_and_id(kind, id);
            let principal = uid(
                "Principal".parse().ok()?,
                principal.to_string().parse().ok()?,
            );
            let action = uid("Action".parse().ok()?, action.parse().ok()?);
            let resource = uid(kind.parse().ok()?, resource.to_string().parse().ok()?);
            let context = Context::from_pairs(attributes.into_iter().map(|(key, value)| {
                (
                    key.into(),
                    cedar_policy::RestrictedExpression::new_bool(value),
                )
            }))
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

    #[test]
    fn workspace_roles_grant_only_registered_actions() {
        let policy = Evaluator::new().unwrap();
        assert!(policy.allows(42, "apps.read", 43, &[Role::Operator]));
        assert!(policy.allows(42, "apps.update", 43, &[Role::Operator]));
        assert!(!policy.allows(42, "apps.delete", 43, &[Role::Operator]));
        assert!(policy.allows(42, APP_DEPLOY, 43, &[Role::Operator]));
        assert!(policy.allows(42, APP_DEPLOY, 43, &[Role::Deployer]));
        assert!(policy.allows(42, APP_DEPLOY, 43, &[Role::Owner]));
        assert!(!policy.allows(42, APP_DEPLOY, 43, &[Role::Viewer]));
        assert!(policy.allows_workspace(42, "apps.create", 43, &[], true));
        assert!(!policy.allows_workspace(42, APP_LOGS_READ, 43, &[], true));
    }

    #[test]
    fn roles_are_explicit_and_unknown_plugin_actions_default_to_deny() {
        let policy = Evaluator::new().unwrap();
        let principal = 42;
        let project = 43;
        assert!(policy.allows(principal, "apps.read", project, &[Role::Viewer]));
        assert!(!policy.allows(principal, "apps.create", project, &[Role::Viewer]));
        assert!(policy.allows(principal, "apps.create", project, &[Role::Deployer]));
        assert!(!policy.allows(
            principal,
            "example.plugin.v1.run",
            project,
            &[Role::Deployer]
        ));
        assert!(!policy.allows(principal, "apps.read", project, &[]));
        assert!(!policy.allows(
            principal,
            APP_LOGS_READ,
            project,
            &[Role::Viewer, Role::Deployer]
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
            logs: LOG_POLICY.parse().unwrap(),
        };
        assert!(!policy.allows(42, "apps.read", 43, &[Role::Viewer]));
    }
}
