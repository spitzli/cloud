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

const orgRoles = [["owner", "Inhaber"], ["admin", "Administrator"], ["member", "Mitglied"]] as const;
const projectRoles = [["reader", "Lesen"], ["deployer", "Deployen"], ["admin", "Projekt-IAM verwalten"]] as const;
const builtInRoles = new Map<string, string>([...orgRoles, ...projectRoles.filter(([id]) => id !== "admin"),
  ["viewer", "Betrachter"], ["operator", "Betreiber"]]);
const permissionNames: Record<string, string> = {
  "apps.read": "Apps lesen", "apps.create": "Apps erstellen", "apps.update": "Apps bearbeiten",
  "apps.delete": "Apps löschen", "apps.deploy": "Apps deployen",
};
const invitationStates: Record<string, string> = {
  pending: "Offen", accepted: "Angenommen", revoked: "Widerrufen", expired: "Abgelaufen",
};
const projectIcons: Record<string, string> = {
  grid: "▦", cube: "◈", globe: "◎", rocket: "▲", database: "▤", lab: "✦",
};

type Option = readonly [string, string];

function form(action: string, fields: string, button: string, modifier = "", drawerTitle?: string): string {
  const drawer = drawerTitle ? ` data-drawer="${e(drawerTitle)}"` : "";
  const markup = `<form method="post"${drawer} class="${modifier}" action="${e(action)}">${fields}<button type="submit">${e(button)}</button></form>`;
  return action.endsWith("/remove") || action.endsWith("/disable")
    ? confirmation(button, "Die Änderung wirkt sich auf den Zugriff aus. Möchtest du fortfahren?", markup) : markup;
}

function buttonForm(action: string, button: string, field = "", value = ""): string {
  const hidden = field ? `<input type="hidden" name="${e(field)}" value="${e(value)}">` : "";
  const markup = `<form method="post" action="${e(action)}">${hidden}<button type="submit" class="secondary">${e(button)}</button></form>`;
  return /\/(remove|revoke|disable|cancel)$/.test(action)
    ? confirmation(button, "Möchtest du diese Aktion wirklich ausführen?", markup) : markup;
}

function labelInput(label: string, name: string, value: string, attributes = ""): string {
  return `<label>${e(label)}<input name="${e(name)}" value="${e(value)}" ${attributes}></label>`;
}

function roleSelect(roles: readonly Option[], current = "", label = "Rolle"): string {
  return `<label>${e(label)}<select name="role" required><option value="">Rolle auswählen</option>${roles.map(([value, name]) =>
    `<option value="${e(value)}"${value === current ? " selected" : ""}>${e(name)}</option>`).join("")}</select></label>`;
}

export function deletionGrace(seconds?: number): string {
  if (seconds === 0) return "Sofort";
  if (seconds === undefined || !Number.isInteger(seconds)) return "–";
  const [unit, divisor] = seconds % 86400 === 0 ? ["day", 86400] : seconds % 3600 === 0 ? ["hour", 3600] : seconds % 60 === 0 ? ["minute", 60] : ["second", 1];
  return new Intl.NumberFormat("de-DE", { style: "unit", unit, unitDisplay: "long" }).format(seconds / divisor);
}

export function date(seconds: number): string {
  const timestamp = new Date(seconds * 1000);
  return Number.isFinite(timestamp.getTime())
    ? new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(timestamp) + " UTC"
    : "Unbekannt";
}

function accountPage(title: string, html: string, parent = { href: "/account", label: "Zum Konto" }): Response {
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
  return `<p><a href="${e(path + "?" + query.toString())}">Weitere anzeigen</a></p>`;
}

function linkList(entries: string[], empty: string): string {
  return entries.length ? `<ul class="resources">${entries.map(entry =>
    `<li><span class="sz-tile" aria-hidden="true"><span class="sz-icon" data-icon="projects"></span></span>${entry}<span class="sz-icon" data-icon="chevron-row" aria-hidden="true"></span></li>`
  ).join("")}</ul>` : emptyState(empty);
}

function workspaceList(data: Page<Workspace>): string {
  return linkList(data.items.filter(workspace => id(workspace.id)).map(workspace =>
    `<a href="/account/workspaces/${workspace.id}">${e(workspace.name || (workspace.personal ? "Persönlicher Workspace" : `Workspace ${workspace.id}`))}</a>` +
    (workspace.personal && workspace.name ? ' <span class="notice">Persönlicher Workspace</span>' : "")), "Du siehst hier Workspaces, für die du Zugriff hast.");
}

function workspaceForm(action: string): string {
  return form(action, labelInput("Name des Workspaces", "name", "", "maxlength=100 required"), "Workspace erstellen", "actions");
}

function organizationFields(org?: Organization): string {
  return labelInput("Name der Organisation", "name", org?.name ?? "", "maxlength=100 required") +
    labelInput("Kurzname", "slug", org?.slug ?? "", 'maxlength=48 pattern="[a-z0-9](?:[a-z0-9\\-]{0,46}[a-z0-9])?" placeholder=beispiel required');
}

/** The signed-in account's operator invitation (Core `/v1/account/customer-setup`). */
export type CustomerSetup = { name: string; slug: string; state: string; organization?: string; provisioning?: string; role?: string };

function setupSection(setup: CustomerSetup | undefined): string {
  if (!setup || !id(setup.organization)) return "";
  const instances = `/account/organizations/${setup.organization}/instances`;
  if (setup.state === "joined" && setup.role !== "owner" && setup.role !== "admin") {
    return `<section><h2>${e(setup.name)}</h2><p>Die Einrichtung unter <code>${e(setup.slug)}</code> ist noch offen. Nur Inhaber und Admins der Organisation können sie starten.</p></section>`;
  }
  return setup.state === "joined"
    ? `<section><h2>${e(setup.name)}</h2><p>Dein Konto ist ${setup.role === "owner" ? "Inhaber" : "Admin"} dieser Organisation. Starte jetzt die Einrichtung unter <code>${e(setup.slug)}</code>.</p>${form("/account/customer-setup/start", "", "Einrichtung starten", "actions")}</section>`
    : `<section><h2>${e(setup.name)}</h2><p>Die Einrichtung ist gestartet.</p><a href="${instances}">Zu den Instanzen</a></section>`;
}

export function overview(workspaces: Page<Workspace>, organizations: Page<Organization> | undefined, current: URLSearchParams, setup?: CustomerSetup): Response {
  const nav = `<nav aria-label="Konto"><a href="/account/iam-projects">IAM-Projektzugriffe</a>
    <a data-drawer-link href="/account/workspace-invitations/accept">Workspace-Einladung einlösen</a>${organizations
    ? '<a data-drawer-link href="/account/organization-invitations/accept">Organisationseinladung einlösen</a><a href="/account/transfers">Übergaben</a>' : ""}</nav>`;
  const organizationsSection = organizations ? `<section><h2>Organisationen</h2>${linkList(
    organizations.items.filter(org => id(org.id)).map(org => `<a href="/account/organizations/${org.id}">${e(org.name)}</a>`),
    "Du gehörst noch keiner Organisation an.",
  )}${more("/account", organizations.nextCursor, "orgAfter", current)}<details><summary>Organisation erstellen</summary>${form("/account/organizations/new", organizationFields(), "Organisation erstellen", "actions")}</details></section>` : "";
  const workspacesSection = `<section><h2>Deine Workspaces</h2>${workspaceList(workspaces)}${more("/account", workspaces.nextCursor, "workspaceAfter", current)}${organizations
    ? `<details><summary>Persönlichen Workspace erstellen</summary>${workspaceForm("/account/workspaces/new")}</details>` : ""}</section>`;
  return page("Mein Konto", `<div class="account-page">${nav}${setupSection(setup)}${organizationsSection}${workspacesSection}</div>`, 200, { logout: true });
}

function memberLabel(member: Member): string {
  return member.email || `Konto ${member.principal}`;
}

function roleName(options: readonly Option[], role: string): string {
  return options.find(([value]) => value === role)?.[1] ?? builtInRoles.get(role) ?? role;
}

function membershipRows(members: Page<Member>, path: string, options: readonly Option[], controls: (member: Member) => string, current?: URLSearchParams): string {
  const rows = members.items.filter(member => id(member.principal)).map(member => `<div class="iam-row"><span aria-hidden="true" class="sz-avatar">${e((member.email || member.principal).slice(0, 2).toUpperCase())}</span><strong>${singleLine(memberLabel(member))}</strong> <span class="notice">${e(roleName(options, member.role))}</span>${controls(member)}</div>`).join("");
  return (rows || "<p>Keine Einträge vorhanden.</p>") + more(path, members.nextCursor, "memberAfter", current);
}

function invitationForm(path: string, roles: readonly Option[]): string {
  return form(path, labelInput("E-Mail der eingeladenen Person", "email", "", "type=email maxlength=254 required") + roleSelect(roles), "Einladung erstellen", "actions");
}

export function organizationView(org: Organization, workspaces: Page<Workspace>, current: URLSearchParams, members?: Page<Member>, invitations?: Page<Invitation>): Response {
  const path = `/account/organizations/${org.id}`;
  const owner = org.role === "owner";
  const canManage = owner || org.role === "admin";
  const assignable = owner ? orgRoles : orgRoles.filter(([role]) => role === "member");
  const invites = assignable.filter(([role]) => role !== "owner");
  const summary = `<section><h2>Organisation</h2><p>${singleLine(org.slug)} · ${e(roleName(orgRoles, org.role))}</p><p>Organisations-ID <code>${e(org.id)}</code></p>${canManage
    ? `<details><summary>Organisation bearbeiten</summary>${form(path + "/edit", organizationFields(org), "Änderungen speichern", "actions")}</details>` : ""}${owner
    ? `<details data-confirm><summary>Organisation archivieren</summary><p>Die Organisation muss frei von eigenen Workspaces sein.</p>${buttonForm(path + "/archive", "Organisation archivieren")}</details>` : ""}</section>`;
  const owned = `<section><h2>Workspaces der Organisation</h2>${workspaceList(workspaces)}${more(path, workspaces.nextCursor, "workspaceAfter", current)}${canManage
    ? `<details><summary>Workspace in dieser Organisation erstellen</summary>${workspaceForm(path + "/workspaces/new")}</details>` : ""}</section>`;
  const roster = members ? `<section><h2>Organisations-IAM</h2>${membershipRows(members, path, orgRoles, member => {
    if (!canManage || (!owner && member.role !== "member")) return "";
    const action = `${path}/members/${member.principal}`;
    return `<details><summary>Mitgliedschaft verwalten</summary>${form(action + "/role", roleSelect(assignable, member.role), "Rolle speichern", "actions")}${buttonForm(action + "/remove", "Mitglied entfernen")}</details>`;
  }, current)}</section>` : "";
  const invitationRows = invitations?.items.filter(item => id(item.id)).map(item =>
    `<div class="iam-row"><strong>${singleLine(item.email ?? item.id)}</strong> <span class="notice">${e(roleName(orgRoles, item.role))} · ${
      e(invitationStates[item.status ?? "pending"] ?? item.status ?? "")}${!item.status || item.status === "pending" ? ` · bis ${e(date(item.expiresAt))}` : ""}</span>${
      canManage && (!item.status || item.status === "pending") && (owner || item.role === "member")
      ? buttonForm(`${path}/invitations/${item.id}/revoke`, "Einladung widerrufen") : ""}</div>`).join("");
  const inviteSection = invitations ? `<section><h2>Einladungen</h2>${invitationRows || "<p>Keine Einladungen vorhanden.</p>"}${more(path, invitations.nextCursor, "inviteAfter", current)}${canManage
    ? `<details><summary>Mitglied einladen</summary>${invitationForm(path + "/invitations/new", invites)}</details>` : ""}</section>` : "";
  return accountPage(org.name, summary + owned + roster + inviteSection +
    (owner ? `<section><h2>IAM-Richtlinien</h2><a href="${path}/iam-policies">Richtlinien verwalten</a> <a href="${path}/iam-groups">Gruppen verwalten</a></section>` : ""));
}

export function redeemView(kind: "organization" | "workspace"): Response {
  const label = kind === "organization" ? "Organisationseinladung" : "Workspace-Einladung";
  return accountPage(`${label} einlösen`, `<section data-drawer-content><p>Verwende das Konto mit der E-Mail-Adresse, an die die Einladung gerichtet ist.</p>${form(
    `/account/${kind}-invitations/accept`,
    labelInput("Einladungscode", "token", "", 'maxlength=128 autocomplete="off" spellcheck="false" required'),
    "Einladung annehmen",
  )}</section>`);
}

export function issuedView(kind: "organization" | "workspace", back: string, invitation: IssuedInvitation): Response {
  return accountPage("Einladung erstellt", `<section><p>Gib diesen Code vertraulich an die eingeladene Person weiter. Er wird hier einmal angezeigt und läuft am ${e(date(invitation.expiresAt))} ab.</p>${labelInput("Einladungscode", "token", invitation.token, 'readonly autocomplete="off" spellcheck="false"')}<a href="/account/${kind}-invitations/accept">Einlöse-Seite öffnen</a></section>`, { href: back, label: "Zurück" });
}

export function workspaceView(workspace: string, projects: Page<Project>, canManage: boolean, name?: string): Response {
  const path = `/account/workspaces/${workspace}`;
  const projectForm = canManage ? `<details><summary>Projekt erstellen</summary>${form(path + "/projects/new",
    labelInput("Projektname", "name", "", "maxlength=80 required"), "Projekt erstellen", "actions")}</details>` : "";
  const transfer = canManage ? `<section><h2>Workspace übertragen</h2><p>Die empfangende Person oder Organisation muss die Übergabe annehmen.</p>${form(path + "/transfers/new",
    '<label>Zieltyp<select name="destinationKind" required><option value="account">Persönliches Konto</option><option value="organization">Organisation</option></select></label>' +
    labelInput("Konto- oder Organisations-ID", "destinationId", "", 'inputmode="numeric" pattern="[1-9][0-9]{0,18}" required'),
    "Übergabe anbieten", "actions", "Übergabe anbieten")}</section>` : "";
  return accountPage(name || "Workspace", `${canManage ? `<nav><a href="${path}/iam">Workspace-IAM</a></nav>` : ""}<section><h2>Projekte</h2>${linkList(
    projects.items.filter(project => id(project.id)).map(project => `<a href="/account/projects/${project.id}/iam"><span aria-hidden="true">${e(projectIcons[project.icon ?? "grid"] ?? projectIcons.grid ?? "")}</span> ${e(project.name || "Unbenanntes Projekt")} · IAM</a>`), "Keine Projekte vorhanden.",
  )}${more(path, projects.nextCursor)}${projectForm}</section>${transfer}`);
}

export function transfersView(transfers: Page<Transfer> & { principal: string }): Response {
  const path = "/account/transfers";
  const states: Record<Transfer["status"], string> = {
    pending: "Offen", accepted: "Angenommen", cancelled: "Widerrufen", expired: "Abgelaufen",
  };
  const destinations: Record<Transfer["destinationKind"], string> = {
    account: "Persönliches Konto", organization: "Organisation", workspace: "Workspace",
  };
  const rows = transfers.items.filter(transfer => id(transfer.id)).map(transfer => {
    const action = path + "/" + transfer.id;
    return `<div class="iam-row"><strong>${transfer.kind === "workspace" ? "Workspace" : "Projekt"} ${e(transfer.resourceId)}</strong>
      <p>${e(destinations[transfer.destinationKind] ?? transfer.destinationKind)} ${e(transfer.destinationId)} · ${e(states[transfer.status] ?? transfer.status)}${transfer.status === "pending" ? ` · bis ${e(date(transfer.expiresAt))}` : ""}</p>
      <nav>${transfer.canAccept ? buttonForm(action + "/accept", "Übergabe annehmen") : ""}${transfer.canCancel ? buttonForm(action + "/cancel", "Übergabe widerrufen") : ""}</nav></div>`;
  }).join("");
  return accountPage("Übergaben", `<section><h2>Ein- und ausgehende Übergaben</h2>
    ${id(transfers.principal) ? `<p>Deine Konto-ID für persönliche Übergaben lautet <code>${e(transfers.principal)}</code>.</p>` : ""}
    ${rows || "<p>Keine Übergaben vorhanden.</p>"}${more(path, transfers.nextCursor)}</section>`);
}

function roleDefinitionForm(action: string, permissions: string[], role?: Role): string {
  const name = labelInput("Rollenname", "name", role?.name ?? "", "maxlength=80 required");
  const revision = role?.revision ? `<input type="hidden" name="revision" value="${e(role.revision)}">` : "";
  const fields = permissions.map(permission => `<label><input type="checkbox" name="permission" value="${e(permission)}"${
    role?.permissions.includes(permission) ? " checked" : ""}>${e(permissionNames[permission] ?? permission)}</label>`).join("");
  return form(action, name + revision + `<fieldset><legend>Berechtigungen</legend>${fields}</fieldset>`, role ? "Rolle speichern" : "Rolle erstellen");
}

export function workspaceIamView(workspace: string, members: Page<Member>, catalog: RoleCatalog, current: URLSearchParams): Response {
  const path = `/account/workspaces/${workspace}/iam`;
  const roles = [...catalog.predefined.map(role => ({ ...role, name: builtInRoles.get(role.id) ?? role.name })), ...catalog.custom];
  const options = roles.filter(role => !role.disabled).map(role => [role.revision ? `${role.id}:${role.revision}` : role.id, role.name] as const);
  const roster = membershipRows(members, path, roles.map(role => [role.id, role.name]), member => {
    const current = options.find(([value]) => value.split(":")[0] === member.role)?.[0];
    const action = `${path}/members/${member.principal}`;
    return `<details><summary>Mitgliedschaft verwalten</summary>${form(action + "/role", roleSelect(options, current), "Rolle speichern", "actions")}${buttonForm(action + "/remove", "Mitglied entfernen")}</details>`;
  }, current);
  const catalogRows = roles.map(role => `<div class="iam-row"><strong>${e(role.name)}</strong>${role.disabled ? ' <span class="notice">Deaktiviert</span>' : ""}
    <div class="notice">${role.permissions.map(permission => e(permissionNames[permission] ?? permission)).join(", ")}</div>${
      !role.disabled && role.revision && id(role.id) ? `<details><summary>Rolle bearbeiten</summary>${roleDefinitionForm(`${path}/roles/${role.id}/edit`, catalog.availablePermissions, role)}${buttonForm(`${path}/roles/${role.id}/disable`, "Rolle deaktivieren", "revision", String(role.revision))}</details>` : ""}</div>`).join("");
  return accountPage("Workspace-IAM", `<nav><a href="/account/workspaces/${workspace}/iam-policies">Richtlinien verwalten</a></nav><section><h2>Mitglieder</h2>${roster}<details><summary>Mitglied einladen</summary>${invitationForm(path + "/invitations/new", options.filter(([role]) => role !== "owner"))}</details></section>
    <section><h2>Rollen</h2>${catalogRows}${more(path, catalog.nextCursor, "roleAfter", current)}<details><summary>Eigene Rolle erstellen</summary>${roleDefinitionForm(path + "/roles/new", catalog.availablePermissions)}</details></section>`, { href: `/account/workspaces/${workspace}`, label: "Zum Workspace" });
}

export function projectIamView(project: string, grants: Page<Member> & { workspace?: string; canManageAdmins?: boolean }, workspaceMembers: Member[]): Response {
  const path = `/account/projects/${project}/iam`;
  const options = projectRoles.filter(([role]) => role !== "admin" || grants.canManageAdmins);
  const workspace = id(grants.workspace) ? `/account/workspaces/${grants.workspace}` : "/account";
  const roster = membershipRows(grants, path, projectRoles, member => {
    if (member.role === "admin" && !grants.canManageAdmins) return "";
    const action = `${path}/members/${member.principal}`;
    return `<details><summary>Projektrolle verwalten</summary>${form(action + "/role", roleSelect(options, member.role), "Rolle speichern", "actions")}${buttonForm(action + "/remove", "Projektrolle entfernen")}</details>`;
  });
  const eligible = workspaceMembers.filter(member => id(member.principal));
  const selectMember = labelInput("Konto-ID eines Workspace-Mitglieds", "principal", "",
    'list="workspace-members" inputmode="numeric" pattern="[1-9][0-9]{0,18}" required');
  const suggestions = `<datalist id="workspace-members">${eligible.map(member =>
    `<option value="${member.principal}" label="${e(memberLabel(member))}"></option>`).join("")}</datalist>`;
  const transfer = grants.canManageAdmins ? `<section><h2>Projekt übertragen</h2><p>Leere Projekte ohne verknüpfte Ressourcen können in einen anderen Workspace verschoben werden.</p>${form(path + "/transfers/new",
    labelInput("ID des Ziel-Workspaces", "destinationWorkspace", "", 'inputmode="numeric" pattern="[1-9][0-9]{0,18}" required'),
    "Übergabe anbieten", "actions", "Übergabe anbieten")}</section>` : "";
  return accountPage("Projekt-IAM", `${grants.canManageAdmins
    ? `<nav><a href="/account/projects/${project}/iam-policies">Richtlinien verwalten</a></nav>` : ""}<section><h2>Direkte Projektrollen</h2><p>Weitere Zugriffe können durch Workspace-Rollen oder separate Freigaben bestehen.</p>${roster}${form(path + "/members/new", selectMember + roleSelect(options), "Projektrolle zuweisen", "actions", "Projektrolle zuweisen")}${suggestions}</section>${transfer}`, { href: workspace, label: "Zur Übersicht" });
}

export function iamPoliciesView(home: string, back: string, allow: IamPolicy, deny: IamPolicy, options: IamOptions, inherited: InheritedIamPolicy[], roles: CustomIamRole[]): Response {
  function section(effect: IamEffect, policy: IamPolicy): string {
    const allowed = effect === "allow";
    const path = `${home}/${effect}`;
    const etag = `<input type="hidden" name="etag" value="${e(policy.etag)}">`;
    const choices: Option[] = allowed
      ? options.roles.map(role => [role.id, builtInRoles.get(role.id) ?? `${role.title} (${role.id})`])
      : options.permissions.map(permission => [permission, permissionNames[permission] ?? permission]);
    const rows = policy.bindings.map((binding, index) => {
      const condition = binding.tag ? ` · ${e(binding.tag.key)}=${e(binding.tag.value)}` : "";
      const expiration = binding.expiresAt === undefined ? "" : ` · bis ${e(date(binding.expiresAt))}`;
      const label = choices.find(([key]) => key === binding.grant)?.[1] ?? builtInRoles.get(binding.grant) ?? binding.grant;
      return `<div class="iam-row"><strong>${e(label)}</strong> <span class="notice">${e(binding.principal)}${expiration}${condition}</span>${form(
        `${path}/remove`, etag + `<input type="hidden" name="index" value="${index}">`, "Regel entfernen",
      )}</div>`;
    }).join("");
    const principal = labelInput("Principal- oder Gruppen-ID", "principal", "", 'inputmode="numeric" pattern="[1-9][0-9]{0,18}" required');
    const select = `<label>${allowed ? "Rolle" : "Berechtigung"}<select name="grant" required>${choices.map(([value, name]) =>
      `<option value="${e(value)}">${e(name)}</option>`).join("")}</select></label>`;
    const expiry = allowed ? labelInput("Ablaufzeitpunkt in Unix-Sekunden (optional)", "expiresAt", "", 'inputmode="numeric"') : "";
    const tag = labelInput("Tag-Schlüssel (optional)", "tagKey", "", "maxlength=32") +
      labelInput("Tag-Wert (optional)", "tagValue", "", "maxlength=64");
    return `<section><h2>${allowed ? "Direkte Freigaben" : "Direkte Sperren"}</h2>${rows || "<p>Keine Regeln vorhanden.</p>"}
      <details><summary>Regel hinzufügen</summary>${form(`${path}/add`, etag + principal + select + expiry + tag, "Regel hinzufügen", "actions")}</details></section>`;
  }
  const parents = inherited.flatMap(entry => entry.policy.bindings.map(binding =>
    `<li><strong>${e(builtInRoles.get(binding.grant) ?? permissionNames[binding.grant] ?? binding.grant)}</strong> · ${e(binding.principal)} · ${entry.effect === "allow" ? "Freigabe" : "Sperre"} · ${e(entry.scope)} / ${e(entry.resourceId)}</li>`,
  ));
  const inheritedSection = parents.length ? `<section><h2>Geerbte Regeln</h2><ul>${parents.join("")}</ul></section>` : "";
  const roleControls = (role?: CustomIamRole) => {
    const path = `${home}/custom-roles/${role?.id ?? "new"}`;
    const version = role ? `<input type="hidden" name="revision" value="${e(role.revision)}">` : "";
    const title = labelInput("Rollenname", "title", role?.title ?? "", "maxlength=100 required");
    const permissions = options.grantablePermissions.map(permission =>
      `<label><input type="checkbox" name="permission" value="${e(permission)}"${role?.permissions.includes(permission)
        ? " checked" : ""}>${e(permissionNames[permission] ?? permission)}</label>`).join("");
    return form(role ? path + "/update" : path, version + title + `<fieldset><legend>Berechtigungen</legend>${permissions}</fieldset>`, "Rolle speichern")
      + (role && !role.disabled ? form(path + "/disable", version + `<input type="hidden" name="title" value="${e(role.title)}">`, "Rolle deaktivieren") : "");
  };
  const rolesSection = `<section><h2>Eigene IAM-Rollen</h2>${roles.map(role =>
    `<details><summary>${e(role.title)}${role.disabled ? " · deaktiviert" : ""}</summary>${roleControls(role)}</details>`).join("")}
    <details><summary>Rolle erstellen</summary>${roleControls()}</details></section>`;
  const tags = home.startsWith("/account/projects/") ? ` <a href="${e(home.replace(/iam-policies$/, "iam-tags"))}">Projekt-Tags</a>` : "";
  return accountPage("IAM-Richtlinien", `${tags}<p>Diese Regeln gelten für diese Ressource und ihre Nachfahren. Eine wirksame Sperre hat Vorrang.</p>${section("allow", allow)}${section("deny", deny)}${inheritedSection}${rolesSection}`, { href: back, label: "Zurück" });
}

export function iamProjectsView(projects: Page<Project>): Response {
  const links = projects.items.filter(project => id(project.id)).map(project =>
    `<a href="/projects/${project.id}/tools">${e(project.name || project.id)}</a>`);
  return accountPage("IAM-Projektzugriffe", `<section><h2>Freigegebene Projekte</h2>${linkList(
    links, "Keine Projekte über IAM-Richtlinien freigegeben.",
  )}${more("/account/iam-projects", projects.nextCursor, "after")}</section>`);
}

export function iamGroupsView(org: string, groups: Page<IamGroup>): Response {
  const orgPath = `/account/organizations/${org}`;
  const path = `${orgPath}/iam-groups`;
  const rows = groups.items.filter(group => id(group.id)).map(group =>
    `<section><h2>${e(group.name)}</h2><p>Gruppen-ID <code>${e(group.id)}</code></p>${form(
      `${path}/${group.id}/members`,
      `<input type="hidden" name="etag" value="${e(group.etag)}"><label>Principal-IDs, eine pro Zeile<textarea name="members" rows="5" spellcheck="false">${e(group.members.join("\n"))}</textarea></label>`,
      "Mitglieder speichern", "", "Mitglieder bearbeiten",
    )}</section>`).join("");
  return accountPage("IAM-Gruppen", `<section><h2>Gruppe erstellen</h2>${form(
    `${path}/new`, labelInput("Name", "name", "", "maxlength=100 required"), "Gruppe erstellen", "", "Gruppe erstellen",
  )}</section>${rows}${more(path, groups.nextCursor, "after")}`, { href: orgPath, label: "Zur Organisation" });
}

export function iamProjectTagsView(project: string, policy: ProjectIamTags): Response {
  const values = Object.entries(policy.tags).map(([key, value]) => `${key}=${value}`).join("\n");
  const home = `/account/projects/${project}`;
  return accountPage("IAM-Projekt-Tags", `<section><h2>Projekt-Tags</h2>${form(
    home + "/iam-tags",
    `<input type="hidden" name="etag" value="${e(policy.etag)}"><label>Tags als Schlüssel=Wert, eine Zeile pro Tag<textarea name="tags" rows="5" spellcheck="false">${e(values)}</textarea></label>`,
    "Tags speichern", "", "Tags bearbeiten",
  )}</section>`, { href: home + "/iam-policies", label: "Zur IAM-Richtlinie" });
}
