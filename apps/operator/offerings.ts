import { formatNumber, t, operatorCan } from "../console/i18n.js";
// Offerings and instances in the operator panel. Core authorizes the staff
// identity on every call; reveals need a reason the customer can read.
import { randomBytes } from "node:crypto";
import { date, deletionGrace } from "../console/account-view.js";
import { now, type ConsoleConfig, type Fetch } from "../console/auth.js";
import { eventLabel, fieldLabels, type OfferingField, confirmation, empty, resourceTable, singleLine, escaping as e, help, helpHeading, helpLabel, instanceStates, page, stateBadge, transitional } from "../console/view.js";

type Session = { accessToken: string; csrf: string };
/** Step-up evidence of the latest login, or why there is none. */
export type StepUpState = { idToken?: string; issued: number; problem?: "missing" | "oversized" };
type Revision = { revision: number; deleteGraceSeconds: number; plan: string; approved: boolean; spec: Spec };
export type Offering = { id: string; version: number; slug: string; name: string; visibility: string; saasMode: boolean; activeRevision: number | null; revisions: Revision[] };
type Instance = {
  id: string; organization: string; organizationName: string; organizationSlug: string; project: string; offering: string;
  revision: number; slug: string; state: string; desiredGeneration: number; observedGeneration: number; progress?: string | null;
  address: string; createdAt: number; deleteAfter?: number | null; deleteGraceSeconds?: number;
  /** false when the project no longer sits in a workspace of the organization. */
  bound: boolean;
};
type Spec = { branding?: { display_name?: string }; fields?: (OfferingField & { secret?: boolean; operator?: string })[]; generated?: (OfferingField & { operator?: string })[]; tools?: { id: string }[] };
type ViewerEntry = { id: string; action?: string; principal?: string | null; actor?: string | null; operator: boolean; staffSubject?: string | null; reason?: string | null; requestId?: string; at?: number; createdAt?: number; expiresAt?: number | null };
/** Database viewer (ADR 0010): customer-approved, reasoned and audited operator access. */
type Viewer = { enabled: boolean; operatorAccess: boolean; grants: ViewerEntry[]; events: ViewerEntry[] };
type Detail = Instance & {
  offeringName: string; spec: Spec; values: Record<string, unknown>;
  secrets: { field: string; origin: string; revision: number; revealed: boolean }[];
  events: { id: string; field: string; action: string; actor?: string | null; operator: boolean; staffSubject?: string | null; reason?: string | null; requestId: string; at: number }[];
};

const ID = /^[1-9][0-9]{0,18}$/;
const FIELD = /^[a-z][a-z0-9_]{0,62}$/;
function visibilities(): Record<string, string> {
  return {
    catalog: t("catalogVisibility"), operator_invite: t("invitationVisibility")
  };
}

function viewerSection(detail: Detail, viewer: Viewer | undefined, session: Session): string {
  if (!viewer) return "";
  const who = (item: ViewerEntry) => item.operator ? `Staff <code>${e(item.staffSubject ?? "")}</code>${item.reason ? ` ${t("reason")} ${e(item.reason)}` : ""}${item.expiresAt ? ` ${t("until")} ${e(date(item.expiresAt))}` : ""}`
    : `${t("account")} <code>${e(item.actor ?? item.principal ?? "")}</code>`;
  const base = `/instances/${e(detail.id)}/viewer`;
  const usable = viewer.enabled && viewer.operatorAccess;
  const actions = usable ? `<form method="post" action="${base}/open">${csrfField(session)}<button type="submit">${t("openDatabase")}</button></form>
    <details><summary>${t("requestAccessWithAReason")}</summary><form method="post" action="${base}/grant">${csrfField(session)}
      <p class="warning" role="note"><strong>${t("theCustomerCanSeeThisAccess")}</strong> ${t("viewerAuditHint")}</p>
      ${helpLabel("viewer-reason", t("reasonLabel"), t("viewerReasonHelp"))}<textarea id="viewer-reason" name="reason" required maxlength="500" rows="3"></textarea>
      <button type="submit">${t("grantAccess")}</button></form></details>
    ${confirmation(t("giveUpMyAccess"), t("confirmEndAccess"), `<form method="post" action="${base}/revoke">${csrfField(session)}<button type="submit" class="secondary">${t("giveUpMyAccess")}</button></form>`)}`
    : `<p class="notice">${viewer.enabled ? t("operatorAccessDisabled") : t("viewerMissing")}</p>`;
  const events = viewer.events.map(event => `<tr><td>${singleLine(date(event.at ?? 0))}</td><td>${e(eventLabel(event.action ?? ""))}</td><td>${who(event)}</td><td><code>${e(event.requestId ?? "")}</code></td></tr>`).join("");
  return `<section>${helpHeading(t("databaseViewer"), t("viewerHelp"))}<p class="notice">${t("viewerScope")}</p>${actions}
    <h3>${t("activeGrants")}</h3>${viewer.grants.length ? `<ul>${viewer.grants.map(grant => `<li>${who(grant)}</li>`).join("")}</ul>` : `<p>${t("none")}</p>`}
    <h3>${t("viewerLog")}</h3>${events ? `<div class="table-scroll" tabindex="0"><table><thead><tr><th scope="col">${t("time")}</th><th scope="col">${t("action")}</th><th scope="col">${t("by")}</th><th scope="col">${t("requestID")}</th></tr></thead><tbody>${events}</tbody></table></div>` : `<p>${t("noEventsYet")}</p>`}</section>`;
}

export function isOfferingsPath(path: string): boolean {
  return /^\/(offerings|instances)(\/|$)/.test(path);
}

function result(status: number, back: string, detail?: string): Response {
  const copy: Record<number, string> = {
    400: t("checkYourEntries"),
    401: t("staffSignInRequired"),
    403: t("fieldPermissionDenied"),
    404: t("entryNotFound"),
    409: t("stateConflict"),
    413: t("specificationTooLarge"),
  };
  return page(t("offeringsAndInstances"), `<section><p>${e(copy[status] ?? t("operatorUnavailable"))}</p>${
    detail ? `<p role="alert"><code>${e(detail)}</code></p>` : ""}</section>`, status, { parent: { href: back, label: t("back") } });
}

/** YAML or JSON text to a JSON value; `undefined` when neither parses. */
export function parseSpec(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    try {
      return Bun.YAML.parse(text);
    } catch {
      return undefined;
    }
  }
}

function csrfField(session: Session): string {
  return `<input type="hidden" name="csrf" value="${e(session.csrf)}">`;
}

type EditDraft = Pick<Offering, "id" | "version" | "name" | "visibility" | "saasMode"> & { code: string };
function editErrors(): Record<string, string> {
  return {
    offeringVersion: t("offeringChanged"),
    saasPlanActive: t("disablePlanFirst"),
    saasPlan: t("activatePlanFirst"),
    saasPlanMismatch: t("activateMatchingRevision"),
    instanceSecrets: t("missingSecretKeyring"),
    saasViewer: t("incompatibleViewer"),
  };
}

function editDrawer(offering: Offering, session: Session, draft?: EditDraft): string {
  const values = draft && draft.version === offering.version ? draft : offering;
  const code = draft && draft.version !== offering.version ? "offeringVersion" : draft?.code;
  return `<details${draft ? " open" : ""}><summary>${t("editOffering")}</summary>
    <form method="post" action="/offerings/${e(offering.id)}/edit">${csrfField(session)}
      <input type="hidden" name="expectedVersion" value="${e(offering.version)}">
      ${code ? `<p role="alert">${e(editErrors()[code] ?? t("couldntSaveTheOffering"))}</p>` : ""}
      <p class="notice">${t("slugLabel")} <code>${e(offering.slug)}</code> ${t("existingInstancesWontChange")}</p>
      <label>Name<input name="name" required maxlength="100" value="${e(values.name)}"></label>
      <label>${t("visibility")}<select name="visibility">${Object.entries(visibilities()).map(([value, text]) =>
        `<option value="${value}"${values.visibility === value ? " selected" : ""}>${e(text)}</option>`).join("")}</select></label>
      <label class="check"><input type="checkbox" name="saasMode" value="true"${values.saasMode ? " checked" : ""}> ${t("saasModeForNewOrganizations")}</label>
      <p class="notice">${t("switchOfferingHint")}</p>
      <button type="submit">${t("saveChanges")}</button>
    </form></details>`;
}

function offeringsView(offerings: Offering[], session: Session, draft?: { offering: string; spec: string; error: string }, edit?: EditDraft): Response {
  const cards = offerings.map(offering => {
    const revisions = offering.revisions.map(revision => `<tr><td>${formatNumber(revision.revision)}</td><td><code>${e(revision.plan)}</code></td><td>${e(deletionGrace(revision.deleteGraceSeconds))}</td><td>${
      revision.revision === offering.activeRevision ? `<span class="sz-badge" data-status="live" data-state="ready">${t("active")}</span>` : revision.approved ? t("approved") : t("draft")}</td><td>${
      revision.revision === offering.activeRevision ? "" : confirmation(
        revision.approved ? t("activate") : t("approveAndActivate"),
        `${offering.name} · Revision ${formatNumber(revision.revision)} ${t("activateRevisionHint")}`,
        `<form method="post" action="/offerings/${e(offering.id)}/revisions/${e(revision.revision)}/activate">${csrfField(session)}<button type="submit">${revision.approved ? t("activate") : t("approveAndActivate")}</button></form>`,
      )}</td></tr>`).join("");
    const failed = draft?.offering === offering.id ? draft : undefined;
    return `<section id="offering-${e(offering.id)}">${helpHeading(offering.name, t("offeringVersionsHelp"))}<dl><dt>${t("slug")}</dt><dd><code>${e(offering.slug)}</code></dd><dt>${t("visibility")}</dt><dd>${e(visibilities()[offering.visibility] ?? offering.visibility)}</dd>
      <dt>${t("saasMode")}</dt><dd>${offering.saasMode ? t("automaticInstance") : t("no")}</dd><dt>${t("offeringID")}</dt><dd><code>${e(offering.id)}</code></dd></dl>
      ${editDrawer(offering, session, edit?.id === offering.id ? edit : undefined)}
      ${revisions ? `<div class="table-scroll" tabindex="0"><table><caption class="notice">${t("revisions")}</caption><thead><tr><th scope="col">Revision</th><th scope="col">Plan</th><th scope="col">${t("gracePeriodLabel")}</th><th scope="col">Status</th><th scope="col"><span class="notice">${t("action")}</span></th></tr></thead><tbody>${revisions}</tbody></table></div>` : `<p>${t("noRevisionsYet")}</p>`}
      <p><a href="/instances?offering=${encodeURIComponent(offering.slug)}">${t("instancesOfThisOffering")}</a></p>
      <details${failed ? " open" : ""}><summary>${t("addRevision")}</summary><form method="post" action="/offerings/${e(offering.id)}/revisions" enctype="multipart/form-data">${csrfField(session)}
        ${failed ? `<p role="alert"><strong>${t("coreRejectedTheSpecification")}</strong> <code>${e(failed.error)}</code></p>` : ""}
        ${helpLabel("spec-" + offering.id, t("specificationYAMLOrJSON"), t("specificationHelp"))}<textarea id="spec-${e(offering.id)}" name="spec" rows="14" spellcheck="false">${e(failed?.spec ?? "")}</textarea>
        ${helpLabel("file-" + offering.id, t("orUploadAFile"), t("uploadPrecedence"))}<input id="file-${e(offering.id)}" type="file" name="file" accept=".yaml,.yml,.json,application/json,application/yaml,text/yaml">
        <p class="notice">${t("use")} <code>lifecycle: { delete_grace: 86400 }</code> ${t("gracePeriodHint")}</p>
        <p class="notice">${t("revisionApprovalHint")}</p>
        <button type="submit">${t("validateAndSaveRevision")}</button></form></details></section>`;
  }).join("");
  const styleNonce = cards ? randomBytes(16).toString("base64") : undefined;
  const editor = styleNonce ? `<script src="/editor.js" nonce="${styleNonce}" defer></script>` : "";
  return page(t("offerings"), `<div class="wide-page">${cards || empty(t("noOfferingsYet"))}
    <details data-primary><summary>${t("createOffering")}</summary><form method="post" action="/offerings">${csrfField(session)}
      ${helpLabel("offering-name", "Name", t("offeringNameHelp"))}<input id="offering-name" name="name" required maxlength="100">
      ${helpLabel("offering-slug", t("slug"), t("offeringSlugHelp"))}<input id="offering-slug" name="slug" required maxlength="48" pattern="[a-z0-9](?:[a-z0-9\\-]{0,46}[a-z0-9])?" spellcheck="false">
      ${helpLabel("offering-visibility", t("visibility"), t("visibilityHelp"))}<select id="offering-visibility" name="visibility">${Object.entries(visibilities()).map(([value, text]) => `<option value="${value}">${e(text)}</option>`).join("")}</select>
      <div class="help-label"><label class="check"><input type="checkbox" name="saasMode" value="true"> ${t("saasModeLabel")}</label>${help(t("saasMode"), t("saasModeHelp"))}</div>
      <button type="submit">${t("createOffering")}</button></form></details></div>${editor}`, 200, { primary: true, styleNonce });
}

function unboundBadge() { return ` <span class="sz-badge" data-status="failed" data-state="paused">${t("projectDisconnected")}</span>`; }

function instancesView(items: Instance[], next: string | undefined, offerings: Offering[], query: URLSearchParams): Response {
  const selected = (name: string, value: string) => query.get(name) === value ? " selected" : "";
  const filters = `<form method="get" action="/instances" class="actions">
    <div class="filter">${helpLabel("filter-state", "Status", t("stateFilterHelp"))}<select id="filter-state" name="state"><option value="">${t("all")}</option>${Object.entries(instanceStates()).map(([value, text]) => `<option value="${value}"${selected("state", value)}>${e(text)}</option>`).join("")}</select></div>
    <div class="filter">${helpLabel("filter-offering", t("offering"), t("offeringFilterHelp"))}<select id="filter-offering" name="offering"><option value="">${t("all")}</option>${offerings.map(item => `<option value="${e(item.slug)}"${selected("offering", item.slug)}>${e(item.name)}</option>`).join("")}</select></div>
    ${query.get("organization") ? `<input type="hidden" name="organization" value="${e(query.get("organization") ?? "")}">` : ""}
    <button type="submit" class="secondary">${t("applyFilters")}</button></form>${query.get("organization") ? `<p>${t("filteredByOrganization")} <code>${e(query.get("organization") ?? "")}</code> · <a href="/instances">${t("removeFilter")}</a></p>` : ""}`;
  const bySlug = new Map(offerings.map(offering => [offering.slug, offering]));
  const displayName = (item: Instance) => {
    const offering = bySlug.get(item.offering);
    const revision = offering?.revisions.find(entry => entry.revision === item.revision);
    return revision?.spec.branding?.display_name || offering?.name || item.offering;
  };
  const rows = items.map(item => [
    `<a href="/instances/${e(item.id)}">${singleLine(item.slug)}</a>`,
    `<a href="/instances?organization=${e(item.organization)}">${e(item.organizationName)}</a>`,
    `${singleLine(displayName(item))} · ${formatNumber(item.revision)}`, stateBadge(item.state) + (item.bound ? "" : unboundBadge()),
    e(item.progress ?? "–"), `${formatNumber(item.observedGeneration)}/${formatNumber(item.desiredGeneration)}`,
  ]);
  const more = next && ID.test(next) ? (() => { const q = new URLSearchParams(query); q.set("after", next); return `<p><a href="/instances?${e(q.toString())}">${t("showMore")}</a></p>`; })() : "";
  return page(t("instances"), `<div class="wide-page"><section>${helpHeading("Filter", t("filtersHelp"))}${filters}</section>
    <section>${helpHeading(t("instanceOverview"), t("instanceOverviewHelp"))}${rows.length
    ? resourceTable([t("slug"), t("organization"), t("offeringRevision"), "Status", t("progress"), "Generation"], rows)
    : empty(t("noInstancesMatchTheseFilters"), true)}${more}</section></div>`, 200, items.some(item => transitional(item.state)) ? { refresh: 10 } : {});
}

function detailView(detail: Detail, session: Session, viewer?: Viewer): Response {
  const nameOf = fieldLabels(detail.spec);
  const operatorPolicy = (field: string) => detail.spec.fields?.find(item => item.id === field && item.secret)?.operator
    ?? detail.spec.generated?.find(item => item.id === field)?.operator;
  const values = Object.entries(detail.values);
  const secrets = detail.secrets.map(secret => {
    const allowed = operatorPolicy(secret.field) === "reveal_with_reason" && detail.state !== "deleted" && detail.bound;
    return `<div class="iam-row"><strong>${nameOf(secret.field)}</strong> <span class="notice">${secret.origin === "generated" ? t("generated") : t("setByCustomer")} · Revision ${formatNumber(secret.revision)}${secret.revealed ? ` ${t("revealedByCustomer")}` : ""}</span>${
      allowed ? `<details><summary>${t("revealWithAReason")}</summary><form method="post" action="/instances/${e(detail.id)}/secrets/${e(secret.field)}/reveal">${csrfField(session)}
        <p class="warning" role="note"><strong>${t("theCustomerCanSeeThisAccess")}</strong> ${t("revealAuditHint")}</p>
        ${helpLabel("reason-" + secret.field, t("reasonLabel"), t("revealReasonHelp"))}<textarea id="reason-${e(secret.field)}" name="reason" required maxlength="500" rows="3"></textarea>
        <button type="submit">${t("revealValue")}</button></form></details>` : `<p class="notice">${detail.bound ? t("revealForbidden") : t("revealDisconnected")}</p>`}</div>`;
  }).join("");
  const events = detail.events.map(event => `<tr><td>${singleLine(date(event.at))}</td><td>${nameOf(event.field)}</td><td>${e(eventLabel(event.action))}</td><td>${
    event.operator ? `Staff <code>${e(event.staffSubject ?? "")}</code> ${t("reason")} ${e(event.reason ?? "")}` : event.actor ? `${t("account")} <code>${e(event.actor)}</code>` : "System"}</td><td><code>${e(event.requestId)}</code></td></tr>`).join("");
  return page(detail.slug, `<div class="wide-page">
    ${detail.bound ? "" : `<section class="warning" role="alert"><p><strong>${t("disconnectedWarning")}</strong> ${t("disconnectedExplanation")}</p></section>`}
    <section>${helpHeading("Status", t("instanceStatusHelp"))}<dl><dt>Status</dt><dd>${stateBadge(detail.state)}${detail.bound ? "" : unboundBadge()}</dd><dt>${t("progress")}</dt><dd>${e(detail.progress ?? "–")}</dd>
      <dt>Generation ${help("Generation", t("generationHelp"))}</dt><dd>${formatNumber(detail.observedGeneration)} ${t("of")} ${formatNumber(detail.desiredGeneration)} ${t("applied")}</dd><dt>${t("address")}</dt><dd>${e(detail.address)}</dd>
      <dt>${t("organization")}</dt><dd><a href="/instances?organization=${e(detail.organization)}">${e(detail.organizationName)}</a> · <code>${e(detail.organizationSlug)}</code> · <code>${e(detail.organization)}</code></dd>
      <dt>${t("project")}</dt><dd><code>${e(detail.project)}</code></dd><dt>${t("offering")}</dt><dd>${e(detail.spec.branding?.display_name || detail.offeringName)} · Revision ${formatNumber(detail.revision)}</dd>
      ${detail.deleteGraceSeconds === undefined ? "" : `<dt>${t("gracePeriodLabel")} ${help(t("gracePeriodLabel"), t("gracePeriodHelp"))}</dt><dd>${e(deletionGrace(detail.deleteGraceSeconds))}</dd>`}
      ${detail.state === "deleting" && typeof detail.deleteAfter === "number" ? `<dt>${t("deletionCanStartOn")} ${help(t("deletionCanStartOn"), t("deletionDateHelp"))}</dt><dd>${e(date(detail.deleteAfter))}</dd>` : ""}
      <dt>${t("instanceID")}</dt><dd><code>${e(detail.id)}</code></dd><dt>${t("created")}</dt><dd>${e(date(detail.createdAt))}</dd></dl>
      ${transitional(detail.state) ? `<p class="notice" role="status" hidden data-refresh-status>${t("refreshesAutomaticallyEvery10Seconds")}</p>` : ""}</section>
    <section>${helpHeading(t("values"), t("instanceValuesHelp"))}${values.length ? `<dl>${values.map(([key, value]) => `<dt>${nameOf(key)}</dt><dd>${e(String(value))}</dd>`).join("")}</dl>` : `<p>${t("noNonsecretValuesSet")}</p>`}</section>
    <section>${helpHeading(t("secrets"), t("secretsHelp"))}${secrets || `<p>${t("noSecretsStored")}</p>`}</section>
    <section>${helpHeading(t("secretLog"), t("secretLogHelp"))}${events ? `<div class="table-scroll" tabindex="0"><table><thead><tr><th scope="col">${t("time")}</th><th scope="col">${t("field")}</th><th scope="col">${t("action")}</th><th scope="col">${t("by")}</th><th scope="col">${t("requestID")}</th></tr></thead><tbody>${events}</tbody></table></div>` : `<p>${t("noEventsYet")}</p>`}</section>
    ${viewerSection(detail, viewer, session)}</div>`,
  200, { parent: { href: "/instances", label: t("viewInstances") }, refresh: transitional(detail.state) ? 10 : undefined });
}

// A login that just happened and still has no usable evidence would only repeat:
// explain the cause instead of offering another login.
const STEP_UP_FRESH_SECONDS = 120;

function stepUpUnavailable(instance: string, cause: string): Response {
  return page(t("cantRevealValue"), `<section class="warning" role="alert"><p><strong>${t("stepUpFailed")}</strong> ${cause}</p>
    <p>${t("stepUpContactAdmin")}</p></section>`, 403, { parent: { href: `/instances/${instance}`, label: t("backToInstance") } });
}

function stepUpCauses() {
  return {
    missing: `${t("missingTokenHint")} <code>openid</code> ${t("scopeMissing")}`,
    oversized: t("oversizedTokenHint"),
    rejected: `${t("rejectedTokenHint")}<code>azp</code>${t("andASecondFactor")}<code>amr</code>${t("forExample")} <code>mfa</code>${t("checkStaffMFA")}`,
  } as const;
}

// Break-glass reveals need a fresh multi-factor login; its ID token is the evidence Core checks.
function reauthenticate(instance: string): Response {
  return page(t("reauthenticate"), `<section class="warning" role="alert"><p><strong>${t("stepUpRequired")}</strong> ${t("stepUpDuration")}</p>
    <a href="/login?next=${e(encodeURIComponent(`/instances/${instance}`))}">${t("reauthenticate")}</a></section>`, 403, { parent: { href: `/instances/${instance}`, label: t("backToInstance") } });
}

function revealedView(instance: string, field: string, value: string): Response {
  return page(t("revealSecret"), `<section class="warning" role="alert"><p><strong>${t("revealVisibleToCustomer")}</strong> ${t("confidentialValueWarning")}</p>
    ${helpLabel("secret", field, t("confidentialValueHelp"))}<input id="secret" value="${e(value)}" readonly autocomplete="off" spellcheck="false">
    <button type="button" data-copy="secret">${t("copy")}</button></section>`, 200, { copy: true, parent: { href: `/instances/${instance}`, label: t("backToInstance") } });
}

export async function offeringsPanel(
  config: ConsoleConfig, fetcher: Fetch, request: Request, session: Session,
  checkCsrf: (given: string, expected: string) => boolean,
  stepUp?: StepUpState,
): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").slice(1);
  const back = parts[0] === "instances" ? (parts[1] ? `/instances/${parts[1]}` : "/instances") : "/offerings";
  const core = (path: string, payload?: object, extra: Record<string, string> = {}, method?: string) => fetcher(`${config.coreOrigin}/v1/operator${path}`, {
    method: method ?? (payload ? "POST" : "GET"), redirect: "error", signal: AbortSignal.timeout(6000),
    headers: { authorization: `Bearer ${session.accessToken}`, accept: "application/json", ...(payload ? { "content-type": "application/json" } : {}), ...extra },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  const list = async (): Promise<Offering[] | Response> => {
    const response = await core("/offerings");
    return response.ok ? (await response.json() as { offerings: Offering[] }).offerings : result(response.status, "/setup");
  };

  if (request.method === "GET") {
    if (parts.length === 1 && parts[0] === "offerings") {
      const offerings = await list();
      return offerings instanceof Response ? offerings : offeringsView(offerings, session);
    }
    if (parts.length === 1 && parts[0] === "instances") {
      const query = new URLSearchParams();
      for (const key of ["state", "offering", "organization", "after"]) {
        const value = url.searchParams.get(key);
        if (value) query.set(key, value);
      }
      const [response, offerings] = await Promise.all([core(`/instances?${query}`), operatorCan("operator.offerings.read")?list():[]]);
      if (offerings instanceof Response) return offerings;
      if (!response.ok) return result(response.status, "/instances");
      const data = await response.json() as { items: Instance[]; nextCursor?: string };
      return instancesView(data.items, data.nextCursor, offerings, query);
    }
    if (parts.length === 2 && parts[0] === "instances" && ID.test(parts[1] ?? "")) {
      const response = await core(`/instances/${parts[1]}`);
      if (!response.ok) return result(response.status, "/instances");
      const detail = await response.json() as Detail;
      const offersViewer = detail.spec.tools?.some(tool => tool.id === "database-viewer");
      const viewer = offersViewer && operatorCan("operator.viewer.access") ? await core(`/instances/${parts[1]}/viewer`) : undefined;
      return detailView(detail, session, viewer?.ok ? await viewer.json() as Viewer : undefined);
    }
    return result(404, "/offerings");
  }
  if (request.method !== "POST") return result(405, back);
  if (request.headers.get("origin") !== config.origin) return result(403, back);
  const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded" && type !== "multipart/form-data") return result(400, back);
  const body = await request.arrayBuffer();
  if (body.byteLength > 256 * 1024) return result(413, back);
  const form = await new Response(body, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
  const csrf = form.get("csrf");
  if (typeof csrf !== "string" || !checkCsrf(csrf, session.csrf)) return result(403, back);
  const done = async (response: Response, next: string) => response.ok
    ? new Response(null, { status: 303, headers: { location: next, "cache-control": "no-store" } })
    : result(response.status, back, response.status === 409
      ? (await response.json().catch(() => ({})) as { error?: string }).error : undefined);

  if (parts.length === 1 && parts[0] === "offerings") {
    const name = form.get("name"), slug = form.get("slug"), visibility = form.get("visibility");
    if (typeof name !== "string" || typeof slug !== "string" || typeof visibility !== "string") return result(400, back);
    return done(await core("/offerings", { name, slug, visibility, saasMode: form.get("saasMode") === "true" }), "/offerings");
  }
  const offering = parts[1] ?? "";
  if (parts.length === 3 && parts[0] === "offerings" && ID.test(offering) && parts[2] === "edit") {
    const name = form.get("name"), visibility = form.get("visibility");
    const expectedVersion = Number(form.get("expectedVersion"));
    const saasMode = form.get("saasMode") === "true";
    if (typeof name !== "string" || typeof visibility !== "string" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) return result(400, back);
    const response = await core(`/offerings/${offering}`, { expectedVersion, name, visibility, saasMode }, {}, "PATCH");
    if (response.status !== 409) return done(response, back);
    const { code } = await response.json() as { code: string };
    const offerings = await list();
    if (offerings instanceof Response) return offerings;
    const view = offeringsView(offerings, session, undefined,
      { id: offering, version: expectedVersion, name, visibility, saasMode, code });
    return new Response(view.body, { status: 409, headers: view.headers });
  }
  if (parts[0] === "offerings" && ID.test(offering) && parts[2] === "revisions") {
    if (parts.length === 3) {
      const file = form.get("file");
      const pasted = form.get("spec");
      const text = file instanceof File && file.size ? await file.text() : typeof pasted === "string" ? pasted : "";
      const spec = parseSpec(text);
      const rejected = async (error: string) => {
        const offerings = await list();
        if (offerings instanceof Response) return offerings;
        const response = offeringsView(offerings, session, { offering, spec: text, error });
        return new Response(response.body, { status: 400, headers: response.headers });
      };
      if (spec === undefined || spec === null || typeof spec !== "object") return rejected(t("enterValidYAMLOrJSON"));
      const response = await core(`/offerings/${offering}/revisions`, { spec });
      if (response.status === 400) {
        const failure = await response.json().catch(() => ({})) as { error?: string; detail?: string };
        return rejected([failure.error, failure.detail].filter(Boolean).join(": ") || t("invalidSpecification"));
      }
      return done(response, "/offerings");
    }
    const revision = parts[3] ?? "";
    if (parts.length === 5 && /^[1-9][0-9]{0,8}$/.test(revision) && parts[4] === "activate") {
      return done(await core(`/offerings/${offering}/revisions/${revision}/activate`, {}), "/offerings");
    }
  }
  const instance = parts[1] ?? "", field = parts[3] ?? "";
  if (parts.length === 4 && parts[0] === "instances" && ID.test(instance) && parts[2] === "viewer") {
    if (parts[3] === "grant") {
      const reason = form.get("reason");
      if (typeof reason !== "string" || !reason.trim() || reason.length > 500) return result(400, back);
      if (stepUp?.problem) return stepUpUnavailable(instance, stepUpCauses()[stepUp.problem]);
      if (!stepUp?.idToken) return reauthenticate(instance);
      const response = await core(`/instances/${instance}/viewer/grant`, { reason }, { "x-spitzli-step-up": stepUp.idToken });
      if (response.status === 403 && (await response.clone().json().catch(() => ({})) as { code?: string }).code === "reauthenticate") {
        return now() - stepUp.issued < STEP_UP_FRESH_SECONDS ? stepUpUnavailable(instance, stepUpCauses().rejected) : reauthenticate(instance);
      }
      return done(response, back);
    }
    if (parts[3] === "revoke") return done(await core(`/instances/${instance}/viewer/grant`, undefined, {}, "DELETE"), back);
    if (parts[3] === "open") {
      // Top-level navigation to the view origin with a one-time ticket; never a frame here.
      if (stepUp?.problem) return stepUpUnavailable(instance, stepUpCauses()[stepUp.problem]);
      if (!stepUp?.idToken) return reauthenticate(instance);
      const response = await core(`/instances/${instance}/viewer/ticket`, {}, { "x-spitzli-step-up": stepUp.idToken });
      if (response.status === 403 && (await response.clone().json().catch(() => ({})) as { code?: string }).code === "reauthenticate") {
        return now() - stepUp.issued < STEP_UP_FRESH_SECONDS ? stepUpUnavailable(instance, stepUpCauses().rejected) : reauthenticate(instance);
      }
      if (!response.ok) return result(response.status, back);
      const ticket = await response.json() as { url?: unknown };
      return typeof ticket.url === "string" && ticket.url.startsWith("https://")
        ? new Response(null, { status: 303, headers: { location: ticket.url, "cache-control": "no-store", "referrer-policy": "no-referrer" } })
        : result(503, back);
    }
  }
  if (parts.length === 5 && parts[0] === "instances" && ID.test(instance) && parts[2] === "secrets" && FIELD.test(field) && parts[4] === "reveal") {
    const reason = form.get("reason");
    if (typeof reason !== "string" || !reason.trim() || reason.length > 500) return result(400, back);
    if (stepUp?.problem) return stepUpUnavailable(instance, stepUpCauses()[stepUp.problem]);
    if (!stepUp?.idToken) return reauthenticate(instance);
    const response = await core(`/instances/${instance}/secrets/${field}/reveal`, { reason }, { "x-spitzli-step-up": stepUp.idToken });
    if (response.status === 403 && (await response.clone().json().catch(() => ({})) as { code?: string }).code === "reauthenticate") {
      return now() - stepUp.issued < STEP_UP_FRESH_SECONDS ? stepUpUnavailable(instance, stepUpCauses().rejected) : reauthenticate(instance);
    }
    if (!response.ok) return result(response.status, back);
    const revealed = await response.json() as { value?: unknown };
    return typeof revealed.value === "string" ? revealedView(instance, field, revealed.value) : result(503, back);
  }
  return result(404, back);
}
