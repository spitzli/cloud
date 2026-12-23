use std::sync::Arc;

use axum::Router;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use connectrpc::{
    ConnectError, ErrorCode, RequestContext, Response, Router as ConnectRouter, ServiceRequest,
    ServiceResult,
};
use sha2::{Digest, Sha256};
use wire::{cloud::FailureCode, iam as w};

use super::{
    accounts::request_id,
    connect::{iam_rpc as rpc, input, mount, output, status, status_as},
    workload_exchange::{IMPERSONATION_PREFIX, token_hash},
};
use crate::{
    domain::{Error, Result},
    identity::Identity,
    storage::{AccountStore, iam_policies as iam},
};

pub fn router(store: Arc<dyn AccountStore>, identity: Identity, workload_exchange: bool) -> Router {
    mount(rpc::IamExt::register(
        Arc::new(IamRpc {
            store,
            identity,
            workload_exchange,
        }),
        ConnectRouter::new(),
    ))
}

struct IamRpc {
    store: Arc<dyn AccountStore>,
    identity: Identity,
    workload_exchange: bool,
}

fn service_target(value: Option<w::ServiceAccountProject>) -> Result<iam::ServiceAccountProject> {
    let target = value.ok_or_else(|| Error::invalid("target"))?;
    Ok(iam::ServiceAccountProject {
        workspace: id(&target.workspace, "workspace")?,
        service_account: id(&target.service_account, "serviceAccount")?,
        project: id(&target.project, "project")?,
    })
}

fn id(value: &str, field: &'static str) -> Result<i64> {
    wire::id::parse(value).ok_or_else(|| Error::invalid(field))
}

fn page(value: &str, size: Option<u32>) -> Result<spitzli_storage::pagination::PageRequest> {
    let after = if value.is_empty() {
        0
    } else {
        id(value, "after")?
    };
    spitzli_storage::pagination::PageRequest::new(after, size)
}

fn target(resource: Option<w::Resource>, effect: i32) -> Result<iam::PolicyTarget> {
    let resource = resource.ok_or_else(|| Error::invalid("resource"))?;
    let scope = match w::Scope::try_from(resource.scope) {
        Ok(w::Scope::Organization) => iam::PolicyScope::Organization,
        Ok(w::Scope::Workspace) => iam::PolicyScope::Workspace,
        Ok(w::Scope::Project) => iam::PolicyScope::Project,
        _ => return Err(Error::invalid("scope")),
    };
    let effect = match w::PolicyEffect::try_from(effect) {
        Ok(w::PolicyEffect::Allow) => iam::PolicyEffect::Allow,
        Ok(w::PolicyEffect::Deny) => iam::PolicyEffect::Deny,
        _ => return Err(Error::invalid("effect")),
    };
    Ok(iam::PolicyTarget {
        scope,
        resource: id(&resource.id, "resource")?,
        effect,
    })
}

fn policy(value: iam::Policy) -> w::Policy {
    w::Policy {
        etag: value.etag,
        bindings: value
            .bindings
            .into_iter()
            .map(|b| w::Binding {
                principal: b.principal,
                grant: b.grant,
                expires_at: b.expires_at,
                tag: b.tag.map(|t| w::Tag {
                    key: t.key,
                    value: t.value,
                }),
            })
            .collect(),
    }
}

fn role(value: iam::CustomIamRole) -> w::CustomRole {
    w::CustomRole {
        id: value.id,
        title: value.title,
        permissions: value.permissions,
        revision: value.revision,
        disabled: value.disabled,
    }
}

fn group(value: iam::IamGroup) -> w::Group {
    w::Group {
        id: value.id,
        name: value.name,
        etag: value.etag,
        members: value.members,
    }
}

fn tags(value: iam::ProjectTags) -> w::ProjectTags {
    w::ProjectTags {
        etag: value.etag,
        tags: value.tags.into_iter().collect(),
    }
}

fn revision(etag: &str, render: impl FnOnce(i64) -> String, min: i64) -> Result<i64> {
    etag.rsplit('-')
        .next()
        .and_then(|part| part.parse().ok())
        .filter(|rev| *rev >= min && render(*rev) == etag)
        .ok_or_else(|| Error::invalid("etag"))
}

fn resource(value: iam::InheritedPolicy) -> w::InheritedPolicy {
    let scope = match iam::PolicyScope::from_path(&value.scope) {
        Some(iam::PolicyScope::Organization) => w::Scope::Organization,
        Some(iam::PolicyScope::Workspace) => w::Scope::Workspace,
        Some(iam::PolicyScope::Project) => w::Scope::Project,
        None => w::Scope::Unspecified,
    };
    w::InheritedPolicy {
        resource: Some(w::Resource {
            scope: scope.into(),
            id: value.resource_id,
        }),
        effect: if value.effect == "deny" {
            w::PolicyEffect::Deny
        } else {
            w::PolicyEffect::Allow
        }
        .into(),
        policy: Some(policy(value.policy)),
    }
}

fn serve<T: buffa::Message>(body: impl prost::Message) -> ServiceResult<T> {
    Ok(Response::ok(output(body)?)?.with_header("cache-control", "no-store"))
}

fn write<T: buffa::Message>(
    outcome: Result<impl prost::Message>,
    correlation: String,
) -> ServiceResult<T> {
    let body = outcome.map_err(|error| {
        let out: ConnectError = if error.code == FailureCode::StaleGeneration {
            status_as(error, ErrorCode::Aborted)
        } else {
            status(error)
        };
        let mut headers = axum::http::HeaderMap::new();
        if let Ok(value) = correlation.parse() {
            headers.insert("x-request-id", value);
        }
        out.with_headers(headers)
    })?;
    Ok(Response::ok(output(body)?)?
        .with_header("cache-control", "no-store")
        .with_header("x-request-id", correlation))
}

macro_rules! procedure {
    ($method:ident, $input:ident, $output:ident, |$store:ident,$account:ident,$request:ident| $body:block) => {
        async fn $method(
            &self,
            context: RequestContext,
            request: ServiceRequest<'_, rpc::$input>,
        ) -> ServiceResult<rpc::$output> {
            let $account = self
                .identity
                .account(context.headers())
                .await
                .map_err(status)?;
            let $request: w::$input = input(request.bytes())?;
            let $store = &self.store;
            $body
        }
    };
}

#[allow(refining_impl_trait)]
impl rpc::Iam for IamRpc {
    procedure!(
        get_iam_policy,
        GetIamPolicyRequest,
        Policy,
        |store, account, request| {
            let target = target(request.resource, request.effect).map_err(status)?;
            serve(policy(
                store
                    .get_iam_policy(&account, target)
                    .await
                    .map_err(status)?,
            ))
        }
    );

    procedure!(
        set_iam_policy,
        SetIamPolicyRequest,
        Policy,
        |store, account, request| {
            let target = target(request.resource, request.effect).map_err(status)?;
            let replacement = request
                .policy
                .ok_or_else(|| status(Error::invalid("policy")))?;
            let expected = target
                .revision(&replacement.etag)
                .ok_or_else(|| status(Error::invalid("etag")))?;
            let bindings = replacement
                .bindings
                .into_iter()
                .map(|b| iam::Binding {
                    principal: b.principal,
                    grant: b.grant,
                    expires_at: b.expires_at,
                    tag: b.tag.map(|t| iam::IamTag {
                        key: t.key,
                        value: t.value,
                    }),
                })
                .collect();
            let correlation = request_id().map_err(status)?;
            write(
                store
                    .set_iam_policy(&account, target, expected, bindings, &correlation)
                    .await
                    .map(policy),
                correlation,
            )
        }
    );

    procedure!(
        list_iam_projects,
        ListIamProjectsRequest,
        ProjectPage,
        |store, account, request| {
            let result = store
                .list_iam_projects(
                    &account,
                    page(&request.after, request.page_size).map_err(status)?,
                )
                .await
                .map_err(status)?;
            serve(w::ProjectPage {
                items: result
                    .items
                    .into_iter()
                    .map(|p| w::Project {
                        id: p.id,
                        name: p.name,
                        icon: p.icon,
                    })
                    .collect(),
                next_cursor: result.next_cursor,
            })
        }
    );

    procedure!(
        list_inherited_iam_policies,
        ListInheritedIamPoliciesRequest,
        InheritedPolicies,
        |store, account, request| {
            let target = target(request.resource, w::PolicyEffect::Allow.into()).map_err(status)?;
            let items = store
                .inherited_iam_policies(&account, target)
                .await
                .map_err(status)?;
            serve(w::InheritedPolicies {
                items: items.into_iter().map(resource).collect(),
            })
        }
    );

    procedure!(
        query_grantable_roles,
        QueryGrantableRolesRequest,
        GrantableRoles,
        |store, account, request| {
            let target = target(request.resource, w::PolicyEffect::Allow.into()).map_err(status)?;
            let value = store
                .policy_options(&account, target)
                .await
                .map_err(status)?;
            serve(w::GrantableRoles {
                roles: value
                    .roles
                    .into_iter()
                    .map(|r| w::GrantableRole {
                        id: r.id,
                        title: r.title,
                        permissions: r.permissions,
                    })
                    .collect(),
                permissions: value.permissions,
                grantable_permissions: value.grantable_permissions,
            })
        }
    );

    procedure!(
        test_iam_permissions,
        TestIamPermissionsRequest,
        TestIamPermissionsResponse,
        |store, account, request| {
            let permissions = store
                .test_iam_permissions(
                    &account,
                    id(&request.project, "project").map_err(status)?,
                    request.permissions,
                )
                .await
                .map_err(status)?;
            serve(w::TestIamPermissionsResponse { permissions })
        }
    );

    procedure!(
        explain_iam_access,
        ExplainIamAccessRequest,
        ExplainIamAccessResponse,
        |store, account, request| {
            let decisions = store
                .explain_iam_permissions(
                    &account,
                    id(&request.project, "project").map_err(status)?,
                    request.permissions,
                )
                .await
                .map_err(status)?;
            serve(w::ExplainIamAccessResponse {
                decisions: decisions
                    .into_iter()
                    .map(|d| {
                        let reason = match d.reason {
                            iam::PermissionReason::Allowed => w::PermissionReason::Allowed,
                            iam::PermissionReason::DenyPolicy => w::PermissionReason::DenyPolicy,
                            iam::PermissionReason::NoGrant => w::PermissionReason::NoGrant,
                            iam::PermissionReason::UnsupportedPermission => {
                                w::PermissionReason::UnsupportedPermission
                            }
                        };
                        w::PermissionDecision {
                            permission: d.permission,
                            allowed: d.allowed,
                            reason: reason.into(),
                        }
                    })
                    .collect(),
            })
        }
    );

    procedure!(
        list_custom_roles,
        ListCustomRolesRequest,
        CustomRoles,
        |store, account, request| {
            let target = target(request.resource, w::PolicyEffect::Allow.into()).map_err(status)?;
            let items = store
                .list_custom_roles(&account, target)
                .await
                .map_err(status)?;
            serve(w::CustomRoles {
                items: items.into_iter().map(role).collect(),
            })
        }
    );

    procedure!(
        create_custom_role,
        CreateCustomRoleRequest,
        CustomRole,
        |store, account, request| {
            let target = target(request.resource, w::PolicyEffect::Allow.into()).map_err(status)?;
            let change = iam::CustomRoleChange {
                id: None,
                expected: 0,
                title: request.title,
                permissions: request.permissions,
                disabled: false,
            };
            let correlation = request_id().map_err(status)?;
            write(
                store
                    .write_custom_role(&account, target, change, &correlation)
                    .await
                    .map(role),
                correlation,
            )
        }
    );

    procedure!(
        update_custom_role,
        UpdateCustomRoleRequest,
        CustomRole,
        |store, account, request| {
            let target = target(request.resource, w::PolicyEffect::Allow.into()).map_err(status)?;
            let replacement = request.role.ok_or_else(|| status(Error::invalid("role")))?;
            let change = iam::CustomRoleChange {
                id: Some(replacement.id),
                expected: replacement.revision,
                title: replacement.title,
                permissions: replacement.permissions,
                disabled: replacement.disabled,
            };
            let correlation = request_id().map_err(status)?;
            write(
                store
                    .write_custom_role(&account, target, change, &correlation)
                    .await
                    .map(role),
                correlation,
            )
        }
    );

    procedure!(
        list_groups,
        ListGroupsRequest,
        GroupPage,
        |store, account, request| {
            let page = store
                .list_iam_groups(
                    &account,
                    id(&request.organization, "organization").map_err(status)?,
                    page(&request.after, request.page_size).map_err(status)?,
                )
                .await
                .map_err(status)?;
            serve(w::GroupPage {
                items: page.items.into_iter().map(group).collect(),
                next_cursor: page.next_cursor,
            })
        }
    );

    procedure!(
        create_group,
        CreateGroupRequest,
        Group,
        |store, account, request| {
            let org = id(&request.organization, "organization").map_err(status)?;
            let correlation = request_id().map_err(status)?;
            write(
                store
                    .create_iam_group(&account, org, request.name, &correlation)
                    .await
                    .map(group),
                correlation,
            )
        }
    );

    procedure!(
        set_group_members,
        SetGroupMembersRequest,
        Group,
        |store, account, request| {
            let org = id(&request.organization, "organization").map_err(status)?;
            let id = id(&request.group, "group").map_err(status)?;
            let expected =
                revision(&request.etag, |rev| iam::group_etag(org, id, rev), 1).map_err(status)?;
            let correlation = request_id().map_err(status)?;
            write(
                store
                    .set_iam_group_members(
                        &account,
                        org,
                        id,
                        expected,
                        request.members,
                        &correlation,
                    )
                    .await
                    .map(group),
                correlation,
            )
        }
    );

    procedure!(
        get_project_tags,
        GetProjectTagsRequest,
        ProjectTags,
        |store, account, request| {
            serve(tags(
                store
                    .get_project_tags(&account, id(&request.project, "project").map_err(status)?)
                    .await
                    .map_err(status)?,
            ))
        }
    );

    procedure!(
        set_project_tags,
        SetProjectTagsRequest,
        ProjectTags,
        |store, account, request| {
            let id = id(&request.project, "project").map_err(status)?;
            let replacement = request.tags.ok_or_else(|| status(Error::invalid("tags")))?;
            let expected =
                revision(&replacement.etag, |rev| format!("tags-{id}-{rev}"), 0).map_err(status)?;
            let correlation = request_id().map_err(status)?;
            write(
                store
                    .set_project_tags(
                        &account,
                        id,
                        expected,
                        replacement.tags.into_iter().collect(),
                        &correlation,
                    )
                    .await
                    .map(tags),
                correlation,
            )
        }
    );

    procedure!(
        set_service_account_impersonator,
        SetServiceAccountImpersonatorRequest,
        SetServiceAccountImpersonatorResponse,
        |store, account, request| {
            let target = service_target(request.target).map_err(status)?;
            let principal = id(&request.principal, "principal").map_err(status)?;
            let correlation = request_id().map_err(status)?;
            let result = store
                .set_service_account_impersonator(
                    &account,
                    target,
                    principal,
                    request.expires_at,
                    request.enabled,
                    &correlation,
                )
                .await
                .map(|revision| w::SetServiceAccountImpersonatorResponse { revision });
            write(result, correlation)
        }
    );

    async fn generate_service_account_access_token(
        &self,
        context: RequestContext,
        request: ServiceRequest<'_, rpc::GenerateServiceAccountAccessTokenRequest>,
    ) -> ServiceResult<rpc::ServiceAccountAccessToken> {
        if !self.workload_exchange {
            return Err(status(FailureCode::OfferingUnavailable.into()));
        }
        let account = self
            .identity
            .account(context.headers())
            .await
            .map_err(status)?;
        let input: w::GenerateServiceAccountAccessTokenRequest = input(request.bytes())?;
        let target = service_target(input.target).map_err(status)?;
        if input.audience != iam::SERVICE_ACCOUNT_READ_AUDIENCE {
            return Err(status(Error::invalid("audience")));
        }
        if input.scopes != [iam::SERVICE_ACCOUNT_READ_SCOPE] {
            return Err(status(Error::invalid("scopes")));
        }
        let mut random = [0_u8; 32];
        getrandom::fill(&mut random).map_err(|_| status(FailureCode::Unavailable.into()))?;
        let access_token = format!("{IMPERSONATION_PREFIX}{}", URL_SAFE_NO_PAD.encode(random));
        let digest = Sha256::digest(access_token.as_bytes()).into();
        let correlation = request_id().map_err(status)?;
        let result = self
            .store
            .issue_service_account_access(&account, target, &digest, &correlation)
            .await
            .map(|expires_in| w::ServiceAccountAccessToken {
                access_token,
                token_type: "Bearer".into(),
                expires_in,
                project: target.project.to_string(),
                audience: iam::SERVICE_ACCOUNT_READ_AUDIENCE.into(),
                scopes: vec![iam::SERVICE_ACCOUNT_READ_SCOPE.into()],
            });
        write(result, correlation)
    }

    async fn list_service_account_apps(
        &self,
        context: RequestContext,
        request: ServiceRequest<'_, rpc::ListServiceAccountAppsRequest>,
    ) -> ServiceResult<rpc::ServiceAccountAppPage> {
        use crate::{domain::Project, storage::workload_exchange::WorkloadCredential};
        if !self.workload_exchange {
            return Err(status(FailureCode::OfferingUnavailable.into()));
        }
        let (digest, impersonated) = token_hash(context.headers()).map_err(status)?;
        if !impersonated {
            return Err(status(FailureCode::Unauthenticated.into()));
        }
        let input: w::ListServiceAccountAppsRequest = input(request.bytes())?;
        let project = Project(id(&input.project, "project").map_err(status)?);
        let cursor = page(&input.after, input.page_size).map_err(status)?;
        let correlation = request_id().map_err(status)?;
        let result = self
            .store
            .workload_apps(
                WorkloadCredential::Impersonated(&digest),
                project,
                cursor,
                &correlation,
            )
            .await
            .map(|page| w::ServiceAccountAppPage {
                items: page
                    .apps
                    .into_iter()
                    .filter_map(|app| {
                        let state = app.state().as_str_name().to_owned();
                        Some(w::ServiceAccountApp {
                            id: app.id?.value,
                            name: app.name,
                            image: app.image,
                            generation: u64::from(app.generation),
                            state,
                        })
                    })
                    .collect(),
                next_cursor: page.next_cursor,
            });
        write(result, correlation)
    }

    procedure!(
        set_project_policy_delegate,
        SetProjectPolicyDelegateRequest,
        ProjectPolicyDelegate,
        |store, account, request| {
            let project = id(&request.project, "project").map_err(status)?;
            let principal = id(&request.principal, "principal").map_err(status)?;
            let correlation = request_id().map_err(status)?;
            let result = store
                .set_project_policy_delegate(
                    &account,
                    project,
                    principal,
                    request.expires_at,
                    &correlation,
                )
                .await
                .map(|()| w::ProjectPolicyDelegate {
                    project: request.project,
                    principal: request.principal,
                    expires_at: request.expires_at,
                });
            write(result, correlation)
        }
    );

    procedure!(
        get_delegated_project_policy,
        GetDelegatedProjectPolicyRequest,
        Policy,
        |store, account, request| {
            let project = id(&request.project, "project").map_err(status)?;
            serve(policy(
                store
                    .read_delegated_project_policy(&account, project)
                    .await
                    .map_err(status)?,
            ))
        }
    );

    procedure!(
        change_delegated_project_binding,
        ChangeDelegatedProjectBindingRequest,
        Policy,
        |store, account, request| {
            let project = id(&request.project, "project").map_err(status)?;
            let recipient = id(&request.principal, "principal").map_err(status)?;
            let target = iam::PolicyTarget {
                scope: iam::PolicyScope::Project,
                resource: project,
                effect: iam::PolicyEffect::Allow,
            };
            let expected = target
                .revision(&request.etag)
                .ok_or_else(|| status(Error::invalid("etag")))?;
            let binding = iam::DelegatedProjectBinding {
                project,
                recipient,
                role: request.role,
                expires_at: request.expires_at,
                remove: request.remove,
                expected,
            };
            let correlation = request_id().map_err(status)?;
            write(
                store
                    .change_delegated_project_binding(&account, binding, &correlation)
                    .await
                    .map(policy),
                correlation,
            )
        }
    );
}
