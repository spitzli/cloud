import { organizationPanels, withOrganization } from "./account-panels.js";
import type { ConsoleConfig, Fetch } from "./auth.js";
import { t } from "./i18n.js";
import {
  iamGroupsView, iamProjectTagsView, iamPoliciesView, iamProjectsView, issuedView, organizationView, overview, projectIamView, redeemView, transfersView, workspaceIamView, workspaceView,
  type CustomerSetup, type Invitation, type IssuedInvitation, type Member, type Organization, type Page, type Project,
  type RoleCatalog, type Transfer, type Workspace,
} from "./account-view.js";
import { instancesPage } from "./instances.js";
import { fail, go, id, page } from "./view.js";
import type { CustomIamRole, IamEffect, IamGroup, IamOptions, IamPolicy, IamResource, InheritedIamPolicy, ProjectIamTags } from "@spitzli/cloud";

type Core = (path: string, method?: string, data?: object) => Promise<Response>;
type Entity = { id: string };
const API = "/v1/account";

class AccountFailure extends Error {
  constructor(readonly response: Response) {
    super(`Account request returned ${response.status}`);
  }
}

function invalid(): never {
  throw new AccountFailure(fail(400, true));
}

function field(form: FormData, name: string, maxLength: number): string {
  const values = form.getAll(name);
  if (values.length !== 1 || typeof values[0] !== "string") return invalid();
  const value = values[0].trim();
  if (value.length < 1 || value.length > maxLength) return invalid();
  return value;
}

function revision(form: FormData, value?: string): number {
  const raw = value ?? field(form, "revision", 10);
  if (!/^[1-9][0-9]{0,9}$/.test(raw) || Number(raw) > 2147483647) return invalid();
  return Number(raw);
}

function workspaceRole(form: FormData): { role: string; roleRevision?: number } {
  const raw = field(form, "role", 32);
  if (["owner", "viewer", "operator", "deployer"].includes(raw)) return { role: raw };
  const [role, version, ...extra] = raw.split(":");
  if (!id(role) || !version || extra.length) return invalid();
  return { role, roleRevision: revision(form, version) };
}

function roleDefinition(form: FormData): { name: string; permissions: string[] } {
  const permissions = form.getAll("permission");
  if (!permissions.every((permission): permission is string => typeof permission === "string")) return invalid();
  return { name: field(form, "name", 160), permissions };
}

// Why Core refused "Einrichtung starten"; nothing was ordered in either case.
function failureCopy(): Record<string, string> {
  return {
    saasPlan: t("setupNoOffering"),
    onboardingRecovery: t("setupPermissionLost"),
    slug: t("setupSlugTaken"),
    instanceDeleting: t("setupDeleting"),
    saasPlanMismatch: t("setupPlanMismatch"),
  };
}

function routeId(value: string | undefined): string {
  if (!id(value)) throw new AccountFailure(fail(404, true));
  return value;
}

function cursor(url: URL, name = "after"): string {
  const value = url.searchParams.get(name);
  if (value === null) return "";
  if (!id(value)) return invalid();
  return `?after=${value}`;
}

export async function accountManagement(
  request: Request,
  url: URL,
  origin: string,
  core: Core,
  expired: () => Response,
  billing?:ConsoleConfig["customerBilling"], fetcher:Fetch=fetch,
): Promise<Response> {
  const parts = url.pathname.slice("/account".length).split("/").slice(1);
  const [scope, resource, action, actor, command] = parts;
  const panels = organizationPanels({ customerBilling: billing });

  function check(response: Response): Response {
    if (!response.ok) throw new AccountFailure(response.status === 401 ? expired() : fail(response.status, true));
    return response;
  }

  async function get<T>(path: string): Promise<T> {
    return await check(await core(path)).json() as T;
  }

  async function submit(path: string, method: string, body?: object): Promise<Response> {
    return check(await core(path, method, body));
  }

  function result(response: Response, next: Response): Response {
    const correlation = response.headers.get("x-request-id");
    if (correlation && /^[a-f0-9]{32}$/.test(correlation)) next.headers.set("X-Request-Id", correlation);
    return next;
  }

  async function created(path: string, body: object, next: string): Promise<Response> {
    const response = await submit(path, "POST", body);
    const created = await response.json() as Entity;
    if (!id(created.id)) throw new AccountFailure(fail(503, true));
    return result(response, go(next + "/" + created.id));
  }

  async function change(path: string, method: string, next: string, body?: object): Promise<Response> {
    return result(await submit(path, method, body), go(next));
  }

  async function invite(path: string, back: string, kind: "organization" | "workspace", body: object): Promise<Response> {
    const response = await submit(path, "POST", body);
    const invitation = await response.json() as IssuedInvitation;
    if (typeof invitation.token !== "string" || !invitation.token || !Number.isFinite(invitation.expiresAt)) {
      throw new AccountFailure(fail(503, true));
    }
    return result(response, issuedView(kind, back, invitation));
  }

  async function overviewPage(): Promise<Response> {
    const [workspaces, organizations, invited] = await Promise.all([
      get<Page<Workspace>>(API + "/workspaces" + cursor(url, "workspaceAfter")),
      core(API + "/organizations" + cursor(url, "orgAfter")),
      customerSetup(),
    ]);
    // Keep the account overview usable while older Core deployments upgrade.
    const available = organizations.status === 404 ? undefined : await check(organizations).json() as Page<Organization>;
    return overview(workspaces, available, url.searchParams, invited, panels);
  }

  // The invitation panel is optional: 404 (no invitation, or a Core without customer
  // setup), a refusal or a transport failure only hide it, never the account overview.
  async function customerSetup(): Promise<CustomerSetup | undefined> {
    try {
      const setup = await core(API + "/customer-setup");
      if (setup.ok) return await setup.json() as CustomerSetup;
      if (setup.status !== 404) console.warn(JSON.stringify({ event: "customer_setup_unavailable", status: setup.status }));
    } catch (error) {
      console.warn(JSON.stringify({ event: "customer_setup_unavailable", error: error instanceof Error ? error.name : "unknown" }));
    }
    return undefined;
  }

  async function organizationPage(organization: string): Promise<Response> {
    const path = `${API}/organizations/${organization}`;
    const [info, workspaces] = await Promise.all([
      get<Organization>(path), get<Page<Workspace>>(path + "/workspaces" + cursor(url, "workspaceAfter")),
    ]);
    if (info.id !== organization) throw new AccountFailure(fail(503, true));
    const canManage = info.role === "owner" || info.role === "admin";
    if (!canManage) return organizationView(info, workspaces, url.searchParams);
    const [members, invitations] = await Promise.all([
      get<Page<Member>>(path + "/members" + cursor(url, "memberAfter")),
      get<Page<Invitation>>(path + "/invitations" + cursor(url, "inviteAfter")),
    ]);
    return withOrganization(info, () => organizationView(info, workspaces, url.searchParams, members, invitations, panels));
  }

  async function workspacePage(workspace: string, iam: boolean): Promise<Response> {
    const path = `${API}/workspaces/${workspace}`;
    if (!iam) {
      const [projects, roles, metadata] = await Promise.all([
        get<Page<Project>>(path + "/projects" + cursor(url)), core(path + "/roles"), core(path),
      ]);
      if (roles.status !== 403 && roles.status !== 404) check(roles);
      const name = metadata.ok ? (await metadata.json() as Workspace).name : undefined;
      return workspaceView(workspace, projects, roles.ok, name);
    }
    const [members, roles] = await Promise.all([
      get<Page<Member>>(path + "/members" + cursor(url, "memberAfter")),
      get<RoleCatalog>(path + "/roles" + cursor(url, "roleAfter")),
    ]);
    return workspaceIamView(workspace, members, roles, url.searchParams);
  }

  async function projectPage(project: string): Promise<Response> {
    const path = `${API}/projects/${project}/members`;
    const grants = await get<Page<Member> & { workspace?: string; canManageAdmins?: boolean }>(path + cursor(url, "memberAfter"));
    const members = grants.canManageAdmins && id(grants.workspace)
      ? (await get<Page<Member>>(`${API}/workspaces/${grants.workspace}/members`)).items : [];
    return projectIamView(project, grants, members);
  }

  async function accept(kind: "organization" | "workspace", form: FormData): Promise<Response> {
    const response = await submit(`${API}/${kind}-invitations/accept`, "POST", { token: field(form, "token", 128) });
    return result(response, go("/account"));
  }

  async function organizationAction(form: FormData): Promise<Response> {
    if (resource === "new" && parts.length === 2) {
      return created(API + "/organizations", { name: field(form, "name", 160), slug: field(form, "slug", 63) }, "/account/organizations");
    }
    const organization = routeId(resource);
    const path = `${API}/organizations/${organization}`;
    const back = `/account/organizations/${organization}`;
    if (action === "edit" && parts.length === 3) {
      return change(path, "PATCH", back, { name: field(form, "name", 160), slug: field(form, "slug", 63) });
    }
    if (action === "archive" && parts.length === 3) return change(path, "DELETE", "/account");
    if (action === "workspaces" && actor === "new" && parts.length === 4) {
      return created(path + "/workspaces", { name: field(form, "name", 160) }, "/account/workspaces");
    }
    if (action === "invitations" && actor === "new" && parts.length === 4) {
      return invite(path + "/invitations", back, "organization", { email: field(form, "email", 254), role: field(form, "role", 16) });
    }
    if (action === "invitations" && command === "revoke" && parts.length === 5) {
      return change(path + "/invitations/" + routeId(actor), "DELETE", back);
    }
    if (action === "members" && parts.length === 5) {
      const member = path + "/members/" + routeId(actor);
      if (command === "role") return change(member, "PUT", back, { role: field(form, "role", 16) });
      if (command === "remove") return change(member, "DELETE", back);
    }
    return fail(404, true);
  }

  async function workspaceAction(form: FormData): Promise<Response> {
    if (resource === "new" && parts.length === 2) {
      return created(API + "/workspaces", { name: field(form, "name", 160) }, "/account/workspaces");
    }
    const workspace = routeId(resource);
    const path = `${API}/workspaces/${workspace}`;
    const home = `/account/workspaces/${workspace}`;
    if (action === "projects" && actor === "new" && parts.length === 4) {
      return change(path + "/projects", "POST", home, { name: field(form, "name", 160) });
    }
    if (action === "transfers" && actor === "new" && parts.length === 4) {
      const destinationKind = field(form, "destinationKind", 16);
      if (destinationKind !== "account" && destinationKind !== "organization") return invalid();
      const destinationId = routeId(field(form, "destinationId", 19));
      return change(path + "/transfers", "POST", "/account/transfers", { destinationKind, destinationId });
    }
    if (action !== "iam") return fail(404, true);
    const back = home + "/iam";
    const category = actor;
    const target = command;
    const actionName = parts[5];
    if (category === "invitations" && target === "new" && parts.length === 5) {
      return invite(path + "/invitations", back, "workspace", { email: field(form, "email", 254), ...workspaceRole(form) });
    }
    if (category === "members" && parts.length === 6) {
      const member = path + "/members/" + routeId(target);
      if (actionName === "role") return change(member + "/role", "PUT", back, workspaceRole(form));
      if (actionName === "remove") return change(member, "DELETE", back);
    }
    if (category === "roles" && target === "new" && parts.length === 5) {
      return change(path + "/roles", "POST", back, roleDefinition(form));
    }
    if (category === "roles" && parts.length === 6) {
      const role = path + "/roles/" + routeId(target);
      const expectedRevision = revision(form);
      if (actionName === "edit") return change(role, "PUT", back, { ...roleDefinition(form), expectedRevision });
      if (actionName === "disable") return change(`${role}?expectedRevision=${expectedRevision}`, "DELETE", back);
    }
    return fail(404, true);
  }

  async function projectAction(form: FormData): Promise<Response> {
    const project = routeId(resource);
    const projectPath = `${API}/projects/${project}`;
    const back = `/account/projects/${project}/iam`;
    if (action !== "iam") return fail(404, true);
    if (actor === "transfers" && command === "new" && parts.length === 5) {
      const destinationWorkspace = routeId(field(form, "destinationWorkspace", 19));
      return change(projectPath + "/transfers", "POST", "/account/transfers", { destinationWorkspace });
    }
    if (actor !== "members") return fail(404, true);
    const path = projectPath + "/members";
    if (command === "new" && parts.length === 5) {
      const principal = routeId(field(form, "principal", 19));
      return change(path + "/" + principal, "PUT", back, { role: field(form, "role", 16) });
    }
    if (parts.length !== 6) return fail(404, true);
    const member = path + "/" + routeId(command);
    if (parts[5] === "role") return change(member, "PUT", back, { role: field(form, "role", 16) });
    if (parts[5] === "remove") return change(member, "DELETE", back);
    return fail(404, true);
  }

  function policyTarget(): IamResource {
    if (scope !== "organizations" && scope !== "workspaces" && scope !== "projects") return invalid();
    return { scope, id: routeId(resource) };
  }

  async function policyPage(): Promise<Response> {
    const target = policyTarget();
    const prefix = `${API}/${target.scope}/${target.id}`;
    const home = `/account/${target.scope}/${target.id}`;
    const [allow, deny, options, inherited, roles] = await Promise.all([
      get<IamPolicy>(prefix + "/iam-policy"), get<IamPolicy>(prefix + "/iam-deny-policy"),
      get<IamOptions>(prefix + "/iam-options"), get<InheritedIamPolicy[]>(prefix + "/iam-inherited-policies"),
      get<CustomIamRole[]>(prefix + "/iam-roles"),
    ]);
    return iamPoliciesView(home + "/iam-policies", target.scope === "organizations" ? home : home + "/iam", allow, deny, options, inherited, roles);
  }

  async function customRoleAction(form: FormData): Promise<Response> {
    const target = policyTarget();
    const prefix = `${API}/${target.scope}/${target.id}/iam-roles`;
    const back = `/account/${target.scope}/${target.id}/iam-policies`;
    const title = field(form, "title", 100);
    const permissions = form.getAll("permission");
    if (!permissions.every((permission): permission is string => typeof permission === "string")) return invalid();
    if (parts.length === 5 && command === "new") return change(prefix, "POST", back, { title, permissions });
    if (parts.length !== 6 || !command || !/^custom\.[1-9][0-9]{0,18}$/.test(command)) return invalid();
    const disabled = parts[5] === "disable";
    if (!disabled && parts[5] !== "update") return invalid();
    return change(prefix + "/" + command, "PUT", back, {
      revision: revision(form), title, permissions: disabled ? [] : permissions, disabled,
    });
  }

  async function policyAction(form: FormData): Promise<Response> {
    const target = policyTarget();
    if (parts.length !== 5 || (actor !== "allow" && actor !== "deny")) return invalid();
    const effect: IamEffect = actor;
    const prefix = `${API}/${target.scope}/${target.id}`;
    const path = prefix + (effect === "deny" ? "/iam-deny-policy" : "/iam-policy");
    const policy = await get<IamPolicy>(path);
    const etag = field(form, "etag", 96);
    if (policy.etag !== etag) return fail(409, true);
    if (command === "add") {
      const principal = routeId(field(form, "principal", 19));
      const grant = field(form, "grant", 128);
      const value = form.get("expiresAt");
      let expiresAt: number | undefined;
      if (value !== null && value !== "") {
        if (effect === "deny" || typeof value !== "string" || !/^[1-9][0-9]{0,12}$/.test(value)) return invalid();
        expiresAt = Number(value);
      }
      const key = form.get("tagKey");
      const tagValue = form.get("tagValue");
      let tag: { key: string; value: string } | undefined;
      if ((key !== null && key !== "") || (tagValue !== null && tagValue !== "")) {
        if (typeof key !== "string" || typeof tagValue !== "string" || !key || !tagValue) return invalid();
        tag = { key, value: tagValue };
      }
      policy.bindings.push({ principal, grant, expiresAt, ...(tag ? { tag } : {}) });
    } else if (command === "remove") {
      const raw = field(form, "index", 2);
      if (!/^(0|[1-9][0-9]?)$/.test(raw) || Number(raw) >= policy.bindings.length) return invalid();
      policy.bindings.splice(Number(raw), 1);
    } else {
      return fail(404, true);
    }
    return change(path, "PUT", `/account/${target.scope}/${target.id}/iam-policies`, policy);
  }

  try {
    const invitation = parts.length === 2 && resource === "accept" &&
      (scope === "organization-invitations" || scope === "workspace-invitations")
      ? (scope === "organization-invitations" ? "organization" : "workspace") : undefined;
    const instances = scope === "organizations" && action === "instances"
      ? (form?: FormData) => instancesPage(core, expired, routeId(resource), parts.slice(3), url, form) : undefined;
    const panel = scope === "organizations" && parts.length === 3
      ? panels.find(item => item.segment === action) : undefined;
    const openPanel = panel ? async (form?: FormData) => {
      const org = routeId(resource);
      const info = await get<Organization>(API + "/organizations/" + org);
      if (info.id !== org || !panel.permits(info.role)) return fail(403, true);
      return withOrganization(info, () => panel.render(info, fetcher, form));
    } : undefined;
    if (request.method === "GET") {
      if (openPanel) return await openPanel();
      if (instances) return await instances();
      if (!parts.length) return await overviewPage();
      if (scope === "iam-projects" && parts.length === 1) {
        return iamProjectsView(await get<Page<Project>>(API + "/iam-projects" + cursor(url)));
      }
      if (invitation) return redeemView(invitation);
      if (parts.length === 3 && action === "iam-policies") return await policyPage();
      if (parts.length === 3 && scope === "projects" && action === "iam-tags") {
        const project = routeId(resource);
        return iamProjectTagsView(project, await get<ProjectIamTags>(`${API}/projects/${project}/iam-tags`));
      }
      if (scope === "organizations" && parts.length === 3 && action === "iam-groups") {
        const org = routeId(resource);
        return iamGroupsView(org, await get<Page<IamGroup>>(`${API}/organizations/${org}/iam-groups` + cursor(url)));
      }
      if (scope === "transfers" && parts.length === 1) {
        return transfersView(await get<Page<Transfer> & { principal: string }>(API + "/transfers" + cursor(url)));
      }
      if (scope === "organizations" && parts.length === 2) return await organizationPage(routeId(resource));
      if (scope === "workspaces" && (parts.length === 2 || (parts.length === 3 && action === "iam"))) {
        return await workspacePage(routeId(resource), action === "iam");
      }
      if (scope === "projects" && parts.length === 3 && action === "iam") return await projectPage(routeId(resource));
      return fail(404, true);
    }
    if (request.method !== "POST") return fail(405, true);
    if (request.headers.get("origin") !== origin) return fail(403, true);
    if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/x-www-form-urlencoded") return invalid();
    const form = await request.formData().catch(invalid);
    if (openPanel) return await openPanel(form);
    if (instances) return await instances(form);
    if (invitation) return await accept(invitation, form);
    if (scope === "customer-setup" && resource === "start" && parts.length === 2) {
      const attempt = await core(API + "/customer-setup/start", "POST");
      if (!attempt.ok && attempt.status !== 401) {
        const failure = (await attempt.json().catch(() => ({})) as { failure?: { field?: string } }).failure;
        const reason = failureCopy()[failure?.field ?? ""];
        if (reason) return page(t("setupDidntStart"), `<section><p>${reason}</p></section>`, attempt.status, { parent: { href: "/account", label: t("backToAccount") } });
      }
      const response = check(attempt);
      const started = await response.json() as CustomerSetup;
      if (!id(started.organization)) throw new AccountFailure(fail(503, true));
      return result(response, go(`/account/organizations/${started.organization}/instances`));
    }
    if (action === "iam-policies") {
      return actor === "custom-roles" ? await customRoleAction(form) : await policyAction(form);
    }
    if (parts.length === 3 && scope === "projects" && action === "iam-tags") {
      const project = routeId(resource);
      const input = form.get("tags");
      if (typeof input !== "string" || input.length > 4096) return invalid();
      const tags: Record<string, string> = Object.create(null);
      for (const raw of input.split(/\r?\n/)) {
        if (!raw.trim()) continue;
        const [key, value, ...extra] = raw.trim().split("=");
        if (!key || !value || extra.length || Object.hasOwn(tags, key)) return invalid();
        tags[key] = value;
      }
      const path = `/account/projects/${project}/iam-tags`;
      return await change(`/v1${path}`, "PUT", path, { etag: field(form, "etag", 96), tags });
    }
    if (scope === "organizations" && action === "iam-groups") {
      const org = routeId(resource);
      const back = `/account/organizations/${org}/iam-groups`;
      const path = `/v1${back}`;
      if (parts.length === 4 && actor === "new") return await change(path, "POST", back, { name: field(form, "name", 100) });
      if (parts.length === 5 && command === "members") {
        const value = form.get("members");
        if (typeof value !== "string" || value.length > 1280) return invalid();
        const members = value.split(/\s+/).filter(Boolean);
        if (members.length > 64 || !members.every(id)) return invalid();
        return await change(path + "/" + routeId(actor), "PUT", back, { etag: field(form, "etag", 96), members });
      }
      return fail(404, true);
    }
    if (scope === "organizations") return await organizationAction(form);
    if (scope === "workspaces") return await workspaceAction(form);
    if (scope === "projects") return await projectAction(form);
    if (scope === "transfers" && parts.length === 3) {
      const transfer = API + "/transfers/" + routeId(resource);
      if (action === "accept") return await change(transfer + "/accept", "POST", "/account/transfers");
      if (action === "cancel") return await change(transfer, "DELETE", "/account/transfers");
    }
    return fail(404, true);
  } catch (error) {
    if (error instanceof AccountFailure) return error.response;
    throw error;
  }
}
