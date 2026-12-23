//! Installation authority is selected by the actual method and URI, never by
//! user-provided claims. Unknown routes have no permission and must be denied.
use axum::http::Method;

pub(super) fn permission(method: &Method, path: &str) -> &'static str {
    let Some(path) = path.strip_prefix('/') else {
        return "";
    };
    let parts: Vec<_> = path.split('/').collect();
    if parts.iter().any(|part| matches!(*part, "" | "." | "..")) {
        return "";
    }
    let method = match *method {
        Method::HEAD => "GET", // axum routes HEAD to the corresponding GET handler.
        _ => method.as_str(),
    };
    let ["v1", "operator", route @ ..] = parts.as_slice() else {
        return match (method, parts.as_slice()) {
            (
                "POST",
                [
                    "spitzli.plugin.control.v1.PluginControl",
                    "ReadInstallation" | "ReadConfiguration",
                ],
            )
            | ("POST", ["spitzli.plugin.control.v1.OperatorGateway", "Catalog"]) => {
                "operator.plugins.read"
            }
            (
                "POST",
                [
                    "spitzli.plugin.control.v1.PluginControl",
                    "Install" | "ChangeInstallation" | "ReplaceConfiguration",
                ],
            )
            | ("POST", ["spitzli.plugin.control.v1.OperatorGateway", "Dispatch"]) => {
                "operator.plugins.write"
            }
            _ => "",
        };
    };
    match (method, route) {
        ("GET", ["config" | "saas"]) => "operator.config.read",
        ("PUT", ["config" | "saas"]) => "operator.config.write",
        ("GET", ["identity"] | ["identity", _, _]) => "operator.identity.read",
        ("PUT" | "DELETE", ["identity", _, _]) => "operator.identity.write",
        ("GET", ["customer-invitations" | "identity-organizations"]
                | ["identity-organizations", _]
                | ["identity-organizations", _, "members" | "groups"]
                | ["identity-organizations", _, "groups", _, "members"]) => "operator.customers.read",
        ("POST", ["customer-invitations"] | ["customer-invitations", _, "retry"]) => "operator.customers.invite",
        ("DELETE", ["customer-invitations" | "onboarded-organizations", _])
        | ("PUT" | "DELETE", ["identity-organizations", _])
        | ("POST", ["identity-organizations" | "customer-invitations", _, "reconcile"]) => "operator.customers.write",
        ("GET", ["offerings"]) => "operator.offerings.read",
        ("PATCH", ["offerings", _])
        | ("POST", ["offerings"] | ["offerings", _, "revisions"]
                    | ["offerings", _, "revisions", _, "activate"]) => "operator.offerings.write",
        ("GET", ["instances"] | ["instances", _]) => "operator.instances.read",
        ("POST", ["instances", _, "resume"]) => "operator.instances.write",
        ("POST", ["instances", _, "secrets", _, "reveal"]) => "operator.instances.reveal",
        ("GET", ["instances", _, "viewer"])
        | ("POST", ["instances", _, "viewer", "ticket" | "grant"])
        | ("DELETE", ["instances", _, "viewer", "grant"]) => "operator.viewer.access",
        ("GET", ["billing", "policy"])
        | ("POST", ["billing", "describe" | "snapshot" | "quote" | "entitlement" | "invoices" | "audit"]) => "operator.billing.read",
        ("PUT", ["billing", "policy"]) => "operator.billing.policy",
        ("POST", ["billing", "configure" | "register_account" | "publish_offer" | "subscribe"
                | "change_plan" | "cancel" | "add_credit" | "checkout" | "reconcile"
                | "portal" | "record_usage" | "close_period" | "settle_invoice"]) => "operator.billing.write",
        ("GET", ["plugins"] | ["plugin", _] | ["plugins", _, _]
            | ["plugin-control", "catalog" | "openapi.json"])
        | ("POST", ["plugin-control", _, "diagnostics"]) => "operator.plugins.read",
        ("PUT", ["plugin", _] | ["plugins", _, _])
        | ("POST", ["plugin-control", _, "install" | "configure" | "activate"
                    | "disable" | "bind" | "upgrade" | "uninstall" | "invoke"])
        // These transports multiplex commands. A read grant alone must never
        // open a channel that can mutate state. Recheck at dispatch as well.
        | ("GET", ["plugin-control", "ws"])
        | ("GET" | "POST" | "DELETE", ["plugin-control", "mcp"]) => "operator.plugins.write",
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Method as M;

    #[test]
    fn exact_routes_separate_discovery_changes_and_sensitive_operations() {
        for (verb, suffix, expected) in [
            (M::HEAD, "config", "config.read"),
            (M::PUT, "config", "config.write"),
            (M::GET, "saas", "config.read"),
            (M::PUT, "identity/instance/password", "identity.write"),
            (
                M::GET,
                "identity-organizations/123/groups/abc/members",
                "customers.read",
            ),
            (
                M::POST,
                "customer-invitations/123/retry",
                "customers.invite",
            ),
            (M::DELETE, "customer-invitations/123", "customers.write"),
            (
                M::POST,
                "offerings/123/revisions/3/activate",
                "offerings.write",
            ),
            (M::GET, "instances/123", "instances.read"),
            (M::POST, "instances/123/resume", "instances.write"),
            (
                M::POST,
                "instances/123/secrets/database/reveal",
                "instances.reveal",
            ),
            (M::POST, "instances/123/viewer/ticket", "viewer.access"),
            (M::POST, "billing/snapshot", "billing.read"),
            (M::POST, "billing/checkout", "billing.write"),
            (M::PUT, "billing/policy", "billing.policy"),
            (M::POST, "plugin-control/123/diagnostics", "plugins.read"),
            (M::POST, "plugin-control/123/invoke", "plugins.write"),
            (M::GET, "plugin-control/ws", "plugins.write"),
            (M::POST, "plugin-control/mcp", "plugins.write"),
        ] {
            let path = format!("/v1/operator/{suffix}");
            assert_eq!(
                permission(&verb, &path),
                format!("operator.{expected}"),
                "{verb} {path}"
            );
        }
        assert_eq!(
            permission(
                &M::POST,
                "/spitzli.plugin.control.v1.OperatorGateway/Catalog"
            ),
            "operator.plugins.read"
        );
        assert_eq!(
            permission(
                &M::POST,
                "/spitzli.plugin.control.v1.OperatorGateway/Dispatch"
            ),
            "operator.plugins.write"
        );
        assert_eq!(
            permission(
                &M::POST,
                "/spitzli.plugin.control.v1.PluginControl/ReadConfiguration"
            ),
            "operator.plugins.read"
        );
        assert_eq!(
            permission(
                &M::POST,
                "/spitzli.plugin.control.v1.PluginControl/ChangeInstallation"
            ),
            "operator.plugins.write"
        );
    }

    #[test]
    fn other_methods_unmapped_actions_and_machine_ingress_have_no_staff_grant() {
        for (verb, path) in [
            (M::POST, "/v1/operator/billing/new_method"),
            (M::POST, "/v1/operator/billing/policy"),
            (M::GET, "/v1/operator/instances/123/secrets/key/reveal"),
            (M::GET, "/v1/operator/instances/123/extra"),
            (M::GET, "/v1/operator/instances/"),
            (M::GET, "/v1/account/instances"),
            (M::POST, "/v1/operator/plugin-control/123/new_method"),
            (M::POST, "/v1/operator/plugin-control/webhooks/123/hook"),
            (
                M::POST,
                "/spitzli.plugin.control.v1.OperatorGateway/NewMethod",
            ),
        ] {
            assert_eq!(permission(&verb, path), "", "{verb} {path}");
        }
    }
}
