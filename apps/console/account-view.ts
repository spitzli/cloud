import { organizationLinks, type OrganizationPanel } from "./account-panels.js";
import { locale, t } from "./i18n.js";
import { confirmation, singleLine, empty as emptyState, escaping as e, id, page } from "./view.js";
import type { CustomIamRole, IamEffect, IamGroup, IamOptions, IamPolicy, InheritedIamPolicy, ProjectIamTags } from "@spitzli/cloud";


export type Page<T> = { items: T[]; nextCursor?: string };
export type Organization = { id: string; name: string; slug: string; role: string };
export type Workspace = { id: string; name?: string; personal?: boolean; organizationId?: string };
export type Project = { id: string; name?: string; icon?: string };
export type Member = { principal: string; email?: string; role: string };
export type Invitation = { id: string; email?: string; role: string; expiresAt: number; status?: string };
export type IssuedInvitation = { token: string; expiresAt: number };
export type Role = { id: string; name: string; permissions: string[]; revision?: number; disabled: boolean };
export type RoleCatalog = { predefined: Role[]; custom: Role[]; availablePermissions: string[]; nextCursor?: string };
export type Transfer = {
  id: string;
  kind: "workspace" | "project";
  resourceId: string;
  destinationKind: "account" | "organization" | "workspace";
  destinationId: string;
  proposedBy: string;
  status: "pending" | "accepted" | "cancelled" | "expired";
  expiresAt: number;
  canAccept: boolean;
  canCancel: boolean;
};

function orgRoles() { return [["owner", t("owner")], ["admin", t("administrator")], ["member", t("member")]] as const; }
function projectRoles() { return [["reader", t("read")], ["deployer", t("deploy")], ["admin", t("manageProjectIAM")]] as const; }
function builtInRoles() { return new Map<string, string>([...orgRoles(), ...projectRoles().filter(([id]) => id !== "admin"),
  ["viewer", t("viewer")], ["operator", t("operator")]]); }
function permissionNames(): Record<string, string> {
  return {
    "apps.read": t("readApps"), "apps.create": t("createApps"), "apps.update": t("editApps"),
    "apps.delete": t("deleteApps"), "apps.deploy": t("deployApps"),
  };
}
function invitationStates(): Record<string, string> {
  return {
    pending: t("open"), accepted: t("accepted"), revoked: t("revoked"), expired: t("expired"),
  };
}
const projectIcons: Record<string, string> = {
  grid: "▦", cube: "◈", globe: "◎", rocket: "▲", database: "▤", lab: "✦",
};

type Option = readonly [string, string];

function form(action: string, fields: string, button: string, modifier = "", drawerTitle?: string): string {
  const drawer = drawerTitle ? ` data-drawer="${e(drawerTitle)}"` : "";
  const markup = `<form method="post"${drawer} class="${modifier}" action="${e(action)}">${fields}<button type="submit">${e(button)}</button></form>`;
  return action.endsWith("/remove") || action.endsWith("/disable")
    ? confirmation(button, t("confirmAccessChange"), markup) : markup;
}

function buttonForm(action: string, button: string, field = "", value = ""): string {
  const hidden = field ? `<input type="hidden" name="${e(field)}" value="${e(value)}">` : "";
  const markup = `<form method="post" action="${e(action)}">${hidden}<button type="submit" class="secondary">${e(button)}</button></form>`;
  return /\/(remove|revoke|disable|cancel)$/.test(action)
    ? confirmation(button, t("confirmAction"), markup) : markup;
}

function labelInput(label: string, name: string, value: string, attributes = ""): string {
  return `<label>${e(label)}<input name="${e(name)}" value="${e(value)}" ${attributes}></label>`;
}

function roleSelect(roles: readonly Option[], current = "", label = t("role")): string {
  return `<label>${e(label)}<select name="role" required><option value="">${t("selectARole")}</option>${roles.map(([value, name]) =>
    `<option value="${e(value)}"${value === current ? " selected" : ""}>${e(name)}</option>`).join("")}</select></label>`;
}

export function deletionGrace(seconds?: number): string {
  if (seconds === 0) return t("immediate");
  if (seconds === undefined || !Number.isInteger(seconds)) return "–";
  const [unit, divisor] = seconds % 86400 === 0 ? ["day", 86400] : seconds % 3600 === 0 ? ["hour", 3600] : seconds % 60 === 0 ? ["minute", 60] : ["second", 1];
  return new Intl.NumberFormat(locale(), { style: "unit", unit, unitDisplay: "long" }).format(seconds / divisor);
}

export function date(seconds: number): string {
  const timestamp = new Date(seconds * 1000);
  return Number.isFinite(timestamp.getTime())
    ? new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(timestamp) + " UTC"
    : t("unknown");
}

function accountPage(title: string, html: string, parent = { href: "/account", label: t("backToAccount") }): Response {
  return page(title, `<div class="account-page">${html}</div>`, 200, { parent });
}

export function more(path: string, cursor: string | undefined, parameter = "after", current?: URLSearchParams): string {
  if (!id(cursor)) return "";
  const query = new URLSearchParams();
  for (const key of ["orgAfter", "workspaceAfter", "memberAfter", "inviteAfter", "roleAfter"]) {
    const value = current?.get(key);
    if (id(value)) query.set(key, value);
  }
  query.set(parameter, cursor);
  return `<p><a href="${e(path + "?" + query.toString())}">${t("showMore")}</a></p>`;
}

function linkList(entries: string[], empty: string): string {
  return entries.length ? `<ul class="resources">${entries.map(entry =>
    `<li><span class="sz-tile" aria-hidden="true"><span class="sz-icon" data-icon="projects"></span></span>${entry}<span class="sz-icon" data-icon="chevron-row" aria-hidden="true"></span></li>`
  ).join("")}</ul>` : emptyState(empty);
}

function workspaceList(data: Page<Workspace>): string {
  return linkList(data.items.filter(workspace => id(workspace.id)).map(workspace =>
    `<a href="/account/workspaces/${workspace.id}">${e(workspace.name || (workspace.personal ? t("personalWorkspace") : `Workspace ${workspace.id}`))}</a>` +
    (workspace.personal && workspace.name ? ` <span class="notice">${t("personalWorkspace")}</span>` : "")), t("workspaceListHint"));
}

function workspaceForm(action: string): string {
  return form(action, labelInput(t("workspaceName"), "name", "", "maxlength=100 required"), t("createWorkspace"), "actions");
}

function organizationFields(org?: Organization): string {
  return labelInput(t("organizationName"), "name", org?.name ?? "", "maxlength=100 required") +
    labelInput(t("slug"), "slug", org?.slug ?? "", `maxlength=48 pattern="[a-z0-9](?:[a-z0-9\\-]{0,46}[a-z0-9])?" placeholder=${t("example")} required`);
}

/** The signed-in account's operator invitation (Core `/v1/account/customer-setup`). */
export type CustomerSetup = { name: string; slug: string; state: string; organization?: string; provisioning?: string; role?: string };

function setupSection(setup: CustomerSetup | undefined): string {
  if (!setup || !id(setup.organization)) return "";
  const instances = `/account/organizations/${setup.organization}/instances`;
  if (setup.state === "joined" && setup.role !== "owner" && setup.role !== "admin") {
    return `<section><h2>${e(setup.name)}</h2><p>${t("setupFor")} <code>${e(setup.slug)}</code> ${t("setupPendingHint")}</p></section>`;
  }
  return setup.state === "joined"
    ? `<section><h2>${e(setup.name)}</h2><p>${t("setupRolePrefix")} ${setup.role === "owner" ? t("owner") : "Admin"} ${t("setupRoleSuffix")} <code>${e(setup.slug)}</code>.</p>${form("/account/customer-setup/start", "", t("startSetup"), "actions")}</section>`
    : `<section><h2>${e(setup.name)}</h2><p>${t("setupHasStarted")}</p><a href="${instances}">${t("viewInstances")}</a></section>`;
}

export function overview(workspaces: Page<Workspace>, organizations: Page<Organization> | undefined, current: URLSearchParams, setup?: CustomerSetup, panels: readonly OrganizationPanel[] = []): Response {
  const nav = `<nav aria-label="${t("account")}"><a href="/account/iam-projects">${t("iamProjectAccess")}</a>
    <a data-drawer-link href="/account/workspace-invitations/accept">${t("redeemWorkspaceInvitation")}</a>${organizations
    ? `<a data-drawer-link href="/account/organization-invitations/accept">${t("redeemOrganizationInvitation")}</a><a href="/account/transfers">${t("transfers")}</a>` : ""}</nav>`;
  const organizationsSection = organizations ? `<section><h2>${t("organizations")}</h2>${linkList(
    organizations.items.filter(org => id(org.id)).map(org => `<div class="bill-line"><a href="/account/organizations/${org.id}">${e(org.name)}</a>${organizationLinks(panels, org).map(link =>
      `<a href="${e(link.href)}">${e(link.title)}</a>`).join("")}</div>`),
    t("noOrganizations"),
  )}${more("/account", organizations.nextCursor, "orgAfter", current)}<details><summary>${t("createOrganization")}</summary>${form("/account/organizations/new", organizationFields(), t("createOrganization"), "actions")}</details></section>` : "";
  const workspacesSection = `<section><h2>${t("yourWorkspaces")}</h2>${workspaceList(workspaces)}${more("/account", workspaces.nextCursor, "workspaceAfter", current)}${organizations
    ? `<details><summary>${t("createPersonalWorkspace")}</summary>${workspaceForm("/account/workspaces/new")}</details>` : ""}</section>`;
  return page(t("myAccount"), `<div class="account-page">${nav}${setupSection(setup)}${organizationsSection}${workspacesSection}</div>`, 200, { logout: true });
}

function memberLabel(member: Member): string {
  return member.email || `${t("account")} ${member.principal}`;
}

function roleName(options: readonly Option[], role: string): string {
  return options.find(([value]) => value === role)?.[1] ?? builtInRoles().get(role) ?? role;
}

function membershipRows(members: Page<Member>, path: string, options: readonly Option[], controls: (member: Member) => string, current?: URLSearchParams): string {
  const rows = members.items.filter(member => id(member.principal)).map(member => `<div class="iam-row"><span aria-hidden="true" class="sz-avatar">${e((member.email || member.principal).slice(0, 2).toUpperCase())}</span><strong>${singleLine(memberLabel(member))}</strong> <span class="notice">${e(roleName(options, member.role))}</span>${controls(member)}</div>`).join("");
  return (rows || `<p>${t("noEntriesYet")}</p>`) + more(path, members.nextCursor, "memberAfter", current);
}

function invitationForm(path: string, roles: readonly Option[]): string {
  return form(path, labelInput(t("inviteesEmailAddress"), "email", "", "type=email maxlength=254 required") + roleSelect(roles), t("createInvitation"), "actions");
}

export function organizationView(org: Organization, workspaces: Page<Workspace>, current: URLSearchParams, members?: Page<Member>, invitations?: Page<Invitation>, panels: readonly OrganizationPanel[] = []): Response {
  const path = `/account/organizations/${org.id}`;
  const owner = org.role === "owner";
  const canManage = owner || org.role === "admin";
  const assignable = owner ? orgRoles() : orgRoles().filter(([role]) => role === "member");
  const invites = assignable.filter(([role]) => role !== "owner");
  const summary = `<section><h2>${t("organization")}</h2><p>${singleLine(org.slug)} · ${e(roleName(orgRoles(), org.role))}</p><p>${t("organizationID")} <code>${e(org.id)}</code></p>${canManage
    ? `<details><summary>${t("editOrganization")}</summary>${form(path + "/edit", organizationFields(org), t("saveChanges"), "actions")}</details>` : ""}${owner
    ? `<details data-confirm><summary>${t("archiveOrganization")}</summary><p>${t("archiveRequirement")}</p>${buttonForm(path + "/archive", t("archiveOrganization"))}</details>` : ""}</section>`;
  const owned = `<section><h2>${t("organizationWorkspaces")}</h2>${workspaceList(workspaces)}${more(path, workspaces.nextCursor, "workspaceAfter", current)}${canManage
    ? `<details><summary>${t("createAWorkspaceInThisOrganization")}</summary>${workspaceForm(path + "/workspaces/new")}</details>` : ""}</section>`;
  const roster = members ? `<section><h2>${t("organizationIAM")}</h2>${membershipRows(members, path, orgRoles(), member => {
    if (!canManage || (!owner && member.role !== "member")) return "";
    const action = `${path}/members/${member.principal}`;
    return `<details><summary>${t("manageMembership")}</summary>${form(action + "/role", roleSelect(assignable, member.role), t("saveRole"), "actions")}${buttonForm(action + "/remove", t("removeMember"))}</details>`;
  }, current)}</section>` : "";
  const invitationRows = invitations?.items.filter(item => id(item.id)).map(item =>
    `<div class="iam-row"><strong>${singleLine(item.email ?? item.id)}</strong> <span class="notice">${e(roleName(orgRoles(), item.role))} · ${
      e(invitationStates()[item.status ?? "pending"] ?? item.status ?? "")}${!item.status || item.status === "pending" ? ` ${t("until")} ${e(date(item.expiresAt))}` : ""}</span>${
      canManage && (!item.status || item.status === "pending") && (owner || item.role === "member")
      ? buttonForm(`${path}/invitations/${item.id}/revoke`, t("revokeInvitation")) : ""}</div>`).join("");
  const inviteSection = invitations ? `<section><h2>${t("invitations")}</h2>${invitationRows || `<p>${t("noInvitationsYet")}</p>`}${more(path, invitations.nextCursor, "inviteAfter", current)}${canManage
    ? `<details><summary>${t("inviteMember")}</summary>${invitationForm(path + "/invitations/new", invites)}</details>` : ""}</section>` : "";
  const sections = organizationLinks(panels, org).map(link =>
    `<section><h2>${e(link.title)}</h2><a href="${e(link.href)}">${e(link.description)}</a></section>`).join("");
  return accountPage(org.name, summary + sections + owned + roster + inviteSection +
    (owner ? `<section><h2>${t("iamPolicies")}</h2><a href="${path}/iam-policies">${t("managePolicies")}</a> <a href="${path}/iam-groups">${t("manageGroups")}</a></section>` : ""));
}

export function redeemView(kind: "organization" | "workspace"): Response {
  const label = kind === "organization" ? t("redeemOrganizationInvitation") : t("redeemWorkspaceInvitation");
  return accountPage(label, `<section data-drawer-content><p>${t("invitationAccountHint")}</p>${form(
    `/account/${kind}-invitations/accept`,
    labelInput(t("invitationCode"), "token", "", 'maxlength=128 autocomplete="off" spellcheck="false" required'),
    t("acceptInvitation"),
  )}</section>`);
}

export function issuedView(kind: "organization" | "workspace", back: string, invitation: IssuedInvitation): Response {
  return accountPage(t("invitationCreated"), `<section><p>${e(t("invitationCodeHint", { date: date(invitation.expiresAt) }))}</p>${labelInput(t("invitationCode"), "token", invitation.token, 'readonly autocomplete="off" spellcheck="false"')}<a href="/account/${kind}-invitations/accept">${t("openInvitationPage")}</a></section>`, { href: back, label: t("back") });
}

export function workspaceView(workspace: string, projects: Page<Project>, canManage: boolean, name?: string): Response {
  const path = `/account/workspaces/${workspace}`;
  const projectForm = canManage ? `<details><summary>${t("createProject")}</summary>${form(path + "/projects/new",
    labelInput(t("projectName"), "name", "", "maxlength=80 required"), t("createProject"), "actions")}</details>` : "";
  const transfer = canManage ? `<section><h2>${t("transferWorkspace")}</h2><p>${t("transferAcceptanceHint")}</p>${form(path + "/transfers/new",
    `<label>${t("destinationType")}<select name="destinationKind" required><option value="account">${t("personalAccount")}</option><option value="organization">${t("organization")}</option></select></label>` +
    labelInput(t("accountOrOrganizationID"), "destinationId", "", 'inputmode="numeric" pattern="[1-9][0-9]{0,18}" required'),
    t("offerTransfer"), "actions", t("offerTransfer"))}</section>` : "";
  return accountPage(name || "Workspace", `${canManage ? `<nav><a href="${path}/iam">${t("workspaceIAM")}</a></nav>` : ""}<section><h2>${t("projects")}</h2>${linkList(
    projects.items.filter(project => id(project.id)).map(project => `<a href="/account/projects/${project.id}/iam"><span aria-hidden="true">${e(projectIcons[project.icon ?? "grid"] ?? projectIcons.grid ?? "")}</span> ${e(project.name || t("untitledProject"))} · IAM</a>`), t("noProjectsYet"),
  )}${more(path, projects.nextCursor)}${projectForm}</section>${transfer}`);
}

export function transfersView(transfers: Page<Transfer> & { principal: string }): Response {
  const path = "/account/transfers";
  const states: Record<Transfer["status"], string> = {
    pending: t("open"), accepted: t("accepted"), cancelled: t("revoked"), expired: t("expired"),
  };
  const destinations: Record<Transfer["destinationKind"], string> = {
    account: t("personalAccount"), organization: t("organization"), workspace: "Workspace",
  };
  const rows = transfers.items.filter(transfer => id(transfer.id)).map(transfer => {
    const action = path + "/" + transfer.id;
    return `<div class="iam-row"><strong>${transfer.kind === "workspace" ? "Workspace" : t("project")} ${e(transfer.resourceId)}</strong>
      <p>${e(destinations[transfer.destinationKind] ?? transfer.destinationKind)} ${e(transfer.destinationId)} · ${e(states[transfer.status] ?? transfer.status)}${transfer.status === "pending" ? ` ${t("until")} ${e(date(transfer.expiresAt))}` : ""}</p>
      <nav>${transfer.canAccept ? buttonForm(action + "/accept", t("acceptTransfer")) : ""}${transfer.canCancel ? buttonForm(action + "/cancel", t("cancelTransfer")) : ""}</nav></div>`;
  }).join("");
  return accountPage(t("transfers"), `<section><h2>${t("incomingAndOutgoingTransfers")}</h2>
    ${id(transfers.principal) ? `<p>${t("personalTransferID")} <code>${e(transfers.principal)}</code>.</p>` : ""}
    ${rows || `<p>${t("noTransfersYet")}</p>`}${more(path, transfers.nextCursor)}</section>`);
}

function roleDefinitionForm(action: string, permissions: string[], role?: Role): string {
  const name = labelInput(t("roleName"), "name", role?.name ?? "", "maxlength=80 required");
  const revision = role?.revision ? `<input type="hidden" name="revision" value="${e(role.revision)}">` : "";
  const fields = permissions.map(permission => `<label><input type="checkbox" name="permission" value="${e(permission)}"${
    role?.permissions.includes(permission) ? " checked" : ""}>${e(permissionNames()[permission] ?? permission)}</label>`).join("");
  return form(action, name + revision + `<fieldset><legend>${t("permissions")}</legend>${fields}</fieldset>`, role ? t("saveRole") : t("createRole"));
}

export function workspaceIamView(workspace: string, members: Page<Member>, catalog: RoleCatalog, current: URLSearchParams): Response {
  const path = `/account/workspaces/${workspace}/iam`;
  const roles = [...catalog.predefined.map(role => ({ ...role, name: builtInRoles().get(role.id) ?? role.name })), ...catalog.custom];
  const options = roles.filter(role => !role.disabled).map(role => [role.revision ? `${role.id}:${role.revision}` : role.id, role.name] as const);
  const roster = membershipRows(members, path, roles.map(role => [role.id, role.name]), member => {
    const current = options.find(([value]) => value.split(":")[0] === member.role)?.[0];
    const action = `${path}/members/${member.principal}`;
    return `<details><summary>${t("manageMembership")}</summary>${form(action + "/role", roleSelect(options, current), t("saveRole"), "actions")}${buttonForm(action + "/remove", t("removeMember"))}</details>`;
  }, current);
  const catalogRows = roles.map(role => `<div class="iam-row"><strong>${e(role.name)}</strong>${role.disabled ? ` <span class="notice">${t("disabled")}</span>` : ""}
    <div class="notice">${role.permissions.map(permission => e(permissionNames()[permission] ?? permission)).join(", ")}</div>${
      !role.disabled && role.revision && id(role.id) ? `<details><summary>${t("editRole")}</summary>${roleDefinitionForm(`${path}/roles/${role.id}/edit`, catalog.availablePermissions, role)}${buttonForm(`${path}/roles/${role.id}/disable`, t("disableRole"), "revision", String(role.revision))}</details>` : ""}</div>`).join("");
  return accountPage(t("workspaceIAM"), `<nav><a href="/account/workspaces/${workspace}/iam-policies">${t("managePolicies")}</a></nav><section><h2>${t("members")}</h2>${roster}<details><summary>${t("inviteMember")}</summary>${invitationForm(path + "/invitations/new", options.filter(([role]) => role !== "owner"))}</details></section>
    <section><h2>${t("roles")}</h2>${catalogRows}${more(path, catalog.nextCursor, "roleAfter", current)}<details><summary>${t("createCustomRole")}</summary>${roleDefinitionForm(path + "/roles/new", catalog.availablePermissions)}</details></section>`, { href: `/account/workspaces/${workspace}`, label: t("backToWorkspace") });
}

export function projectIamView(project: string, grants: Page<Member> & { workspace?: string; canManageAdmins?: boolean }, workspaceMembers: Member[]): Response {
  const path = `/account/projects/${project}/iam`;
  const options = projectRoles().filter(([role]) => role !== "admin" || grants.canManageAdmins);
  const workspace = id(grants.workspace) ? `/account/workspaces/${grants.workspace}` : "/account";
  const roster = membershipRows(grants, path, projectRoles(), member => {
    if (member.role === "admin" && !grants.canManageAdmins) return "";
    const action = `${path}/members/${member.principal}`;
    return `<details><summary>${t("manageProjectRole")}</summary>${form(action + "/role", roleSelect(options, member.role), t("saveRole"), "actions")}${buttonForm(action + "/remove", t("removeProjectRole"))}</details>`;
  });
  const eligible = workspaceMembers.filter(member => id(member.principal));
  const selectMember = labelInput(t("workspaceMembersAccountID"), "principal", "",
    'list="workspace-members" inputmode="numeric" pattern="[1-9][0-9]{0,18}" required');
  const suggestions = `<datalist id="workspace-members">${eligible.map(member =>
    `<option value="${member.principal}" label="${e(memberLabel(member))}"></option>`).join("")}</datalist>`;
  const transfer = grants.canManageAdmins ? `<section><h2>${t("transferProject")}</h2><p>${t("transferProjectHint")}</p>${form(path + "/transfers/new",
    labelInput(t("destinationWorkspaceID"), "destinationWorkspace", "", 'inputmode="numeric" pattern="[1-9][0-9]{0,18}" required'),
    t("offerTransfer"), "actions", t("offerTransfer"))}</section>` : "";
  return accountPage(t("projectIAM"), `${grants.canManageAdmins
    ? `<nav><a href="/account/projects/${project}/iam-policies">${t("managePolicies")}</a></nav>` : ""}<section><h2>${t("directProjectRoles")}</h2><p>${t("projectAccessHint")}</p>${roster}${form(path + "/members/new", selectMember + roleSelect(options), t("assignProjectRole"), "actions", t("assignProjectRole"))}${suggestions}</section>${transfer}`, { href: workspace, label: t("backToOverview") });
}

export function iamPoliciesView(home: string, back: string, allow: IamPolicy, deny: IamPolicy, options: IamOptions, inherited: InheritedIamPolicy[], roles: CustomIamRole[]): Response {
  function section(effect: IamEffect, policy: IamPolicy): string {
    const allowed = effect === "allow";
    const path = `${home}/${effect}`;
    const etag = `<input type="hidden" name="etag" value="${e(policy.etag)}">`;
    const choices: Option[] = allowed
      ? options.roles.map(role => [role.id, builtInRoles().get(role.id) ?? `${role.title} (${role.id})`])
      : options.permissions.map(permission => [permission, permissionNames()[permission] ?? permission]);
    const rows = policy.bindings.map((binding, index) => {
      const condition = binding.tag ? ` · ${e(binding.tag.key)}=${e(binding.tag.value)}` : "";
      const expiration = binding.expiresAt === undefined ? "" : ` ${t("until")} ${e(date(binding.expiresAt))}`;
      const label = choices.find(([key]) => key === binding.grant)?.[1] ?? builtInRoles().get(binding.grant) ?? binding.grant;
      return `<div class="iam-row"><strong>${e(label)}</strong> <span class="notice">${e(binding.principal)}${expiration}${condition}</span>${form(
        `${path}/remove`, etag + `<input type="hidden" name="index" value="${index}">`, t("removeRule"),
      )}</div>`;
    }).join("");
    const principal = labelInput(t("principalOrGroupID"), "principal", "", 'inputmode="numeric" pattern="[1-9][0-9]{0,18}" required');
    const select = `<label>${allowed ? t("role") : t("permission")}<select name="grant" required>${choices.map(([value, name]) =>
      `<option value="${e(value)}">${e(name)}</option>`).join("")}</select></label>`;
    const expiry = allowed ? labelInput(t("expirationTimeInUnixSecondsOptional"), "expiresAt", "", 'inputmode="numeric"') : "";
    const tag = labelInput(t("tagKeyOptional"), "tagKey", "", "maxlength=32") +
      labelInput(t("tagValueOptional"), "tagValue", "", "maxlength=64");
    return `<section><h2>${allowed ? t("directAllowRules") : t("directDenyRules")}</h2>${rows || `<p>${t("noRulesYet")}</p>`}
      <details><summary>${t("addRule")}</summary>${form(`${path}/add`, etag + principal + select + expiry + tag, t("addRule"), "actions")}</details></section>`;
  }
  const parents = inherited.flatMap(entry => entry.policy.bindings.map(binding =>
    `<li><strong>${e(builtInRoles().get(binding.grant) ?? permissionNames()[binding.grant] ?? binding.grant)}</strong> · ${e(binding.principal)} · ${entry.effect === "allow" ? t("allow") : t("deny")} · ${e(entry.scope)} / ${e(entry.resourceId)}</li>`,
  ));
  const inheritedSection = parents.length ? `<section><h2>${t("inheritedRules")}</h2><ul>${parents.join("")}</ul></section>` : "";
  const roleControls = (role?: CustomIamRole) => {
    const path = `${home}/custom-roles/${role?.id ?? "new"}`;
    const version = role ? `<input type="hidden" name="revision" value="${e(role.revision)}">` : "";
    const title = labelInput(t("roleName"), "title", role?.title ?? "", "maxlength=100 required");
    const permissions = options.grantablePermissions.map(permission =>
      `<label><input type="checkbox" name="permission" value="${e(permission)}"${role?.permissions.includes(permission)
        ? " checked" : ""}>${e(permissionNames()[permission] ?? permission)}</label>`).join("");
    return form(role ? path + "/update" : path, version + title + `<fieldset><legend>${t("permissions")}</legend>${permissions}</fieldset>`, t("saveRole"))
      + (role && !role.disabled ? form(path + "/disable", version + `<input type="hidden" name="title" value="${e(role.title)}">`, t("disableRole")) : "");
  };
  const rolesSection = `<section><h2>${t("customIAMRoles")}</h2>${roles.map(role =>
    `<details><summary>${e(role.title)}${role.disabled ? ` ${t("disabledDetail")}` : ""}</summary>${roleControls(role)}</details>`).join("")}
    <details><summary>${t("createRole")}</summary>${roleControls()}</details></section>`;
  const tags = home.startsWith("/account/projects/") ? ` <a href="${e(home.replace(/iam-policies$/, "iam-tags"))}">${t("projectTags")}</a>` : "";
  return accountPage(t("iamPolicies"), `${tags}<p>${t("ruleInheritanceHint")}</p>${section("allow", allow)}${section("deny", deny)}${inheritedSection}${rolesSection}`, { href: back, label: t("back") });
}

export function iamProjectsView(projects: Page<Project>): Response {
  const links = projects.items.filter(project => id(project.id)).map(project =>
    `<a href="/projects/${project.id}/tools">${e(project.name || project.id)}</a>`);
  return accountPage(t("iamProjectAccess"), `<section><h2>${t("sharedProjects")}</h2>${linkList(
    links, t("noProjectsSharedThroughIAMPolicies"),
  )}${more("/account/iam-projects", projects.nextCursor, "after")}</section>`);
}

export function iamGroupsView(org: string, groups: Page<IamGroup>): Response {
  const orgPath = `/account/organizations/${org}`;
  const path = `${orgPath}/iam-groups`;
  const rows = groups.items.filter(group => id(group.id)).map(group =>
    `<section><h2>${e(group.name)}</h2><p>${t("groupID")} <code>${e(group.id)}</code></p>${form(
      `${path}/${group.id}/members`,
      `<input type="hidden" name="etag" value="${e(group.etag)}"><label>${t("principalIDsOnePerLine")}<textarea name="members" rows="5" spellcheck="false">${e(group.members.join("\n"))}</textarea></label>`,
      t("saveMembers"), "", t("editMembers"),
    )}</section>`).join("");
  return accountPage(t("iamGroups"), `<section><h2>${t("createGroup")}</h2>${form(
    `${path}/new`, labelInput("Name", "name", "", "maxlength=100 required"), t("createGroup"), "", t("createGroup"),
  )}</section>${rows}${more(path, groups.nextCursor, "after")}`, { href: orgPath, label: t("backToOrganization") });
}

export function iamProjectTagsView(project: string, policy: ProjectIamTags): Response {
  const values = Object.entries(policy.tags).map(([key, value]) => `${key}=${value}`).join("\n");
  const home = `/account/projects/${project}`;
  return accountPage(t("iamProjectTags"), `<section><h2>${t("projectTags")}</h2>${form(
    home + "/iam-tags",
    `<input type="hidden" name="etag" value="${e(policy.etag)}"><label>${t("tagFormatHint")}<textarea name="tags" rows="5" spellcheck="false">${e(values)}</textarea></label>`,
    t("saveTags"), "", t("editTags"),
  )}</section>`, { href: home + "/iam-policies", label: t("backToIAMPolicy") });
}
