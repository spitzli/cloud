//! Built-in project roles and fail-closed Cedar evaluation.

use cedar_policy::{Authorizer, Context, Decision, Entities, EntityUid, PolicySet, Request};

const POLICY: &str = r#"
permit (principal, action == Action::"apps.read", resource)
    when { context.viewer || context.deployer };
permit (principal, action in [Action::"apps.create", Action::"apps.update", Action::"apps.delete"], resource)
    when { context.deployer };
"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Viewer,
    Deployer,
}

impl Role {
    pub fn from_database(value: &str) -> Option<Self> {
        match value {
            "viewer" => Some(Self::Viewer),
            "deployer" => Some(Self::Deployer),
            _ => None,
        }
    }
}

pub struct Evaluator(PolicySet);

impl Evaluator {
    pub fn new() -> Result<Self, Box<cedar_policy::ParseErrors>> {
        POLICY.parse().map(Self).map_err(Box::new)
    }

    pub fn allows(&self, principal: i64, action: &str, project: i64, roles: &[Role]) -> bool {
        let request = (|| {
            let uid = |kind, id| EntityUid::from_type_name_and_id(kind, id);
            let principal = uid(
                "Principal".parse().ok()?,
                principal.to_string().parse().ok()?,
            );
            let action = uid("Action".parse().ok()?, action.parse().ok()?);
            let resource = uid("Project".parse().ok()?, project.to_string().parse().ok()?);
            let context = Context::from_pairs([
                (
                    "viewer".into(),
                    cedar_policy::RestrictedExpression::new_bool(roles.contains(&Role::Viewer)),
                ),
                (
                    "deployer".into(),
                    cedar_policy::RestrictedExpression::new_bool(roles.contains(&Role::Deployer)),
                ),
            ])
            .ok()?;
            Request::new(principal, action, resource, context, None).ok()
        })();
        let Some(request) = request else {
            return false;
        };
        let response = Authorizer::new().is_authorized(&request, &self.0, &Entities::empty());
        response.decision() == Decision::Allow && response.diagnostics().errors().next().is_none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    }

    #[test]
    fn cedar_errors_deny_even_when_another_policy_permits() {
        let policy = Evaluator(
            r#"permit(principal, action, resource);
               permit(principal, action, resource) when { context.missing };"#
                .parse()
                .unwrap(),
        );
        assert!(!policy.allows(42, "apps.read", 43, &[Role::Viewer]));
    }
}
