import { t } from "../console/i18n.js";
// Customer invitations in the operator panel. Core creates the provider
// organization and account; the Core organization follows the customer's first
// sign-in, the SaaS instance the customer's "Einrichtung starten".
import { randomBytes } from "node:crypto";
import { date } from "../console/account-view.js";
import type { ConsoleConfig, Fetch } from "../console/auth.js";
import { confirmation, empty, resourceTable, singleLine, escaping as e, helpHeading, helpLabel, page } from "../console/view.js";

type Session = { accessToken: string; csrf: string };
type Invitation = { id: string; name: string; slug: string; email?: string | null; state: string; organization?: string | null; createdAt: number; expiresAt: number;
  providerCleanup?: boolean; cleanupHold?: boolean; holdReason?: string | null; cleanupConfirmed?: boolean; providerRemoved?: boolean; organizationArchived?: boolean };

const ID = /^[1-9][0-9]{0,18}$/;

// JavaScript trim also strips BOM and misses U+0085. Match Rust str::trim.
const trimInvitation = (value: string) => value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");

/** The identity plugin's input rules, as Core and the database check them. */
export function validInvitationInput(input: { name: string; email: string; givenName: string; familyName: string }): boolean {
  const text = (value: string) => value !== "" && value === trimInvitation(value) && Buffer.byteLength(value) <= 100 && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
  const [local, domain, ...more] = input.email.split("@");
  return [input.name, input.givenName, input.familyName].every(text)
    && input.email.length <= 200 && /^[!-~]+$/.test(input.email) && more.length === 0
    && local !== undefined && local.length >= 1 && local.length <= 64 && domain !== undefined && domain.includes(".");
}

function states(): Record<string, string> {
  return {
    pending: t("awaitingProvider"),
    invited: t("invited"),
    joined: t("signedInSetupPending"),
    started: t("setupStarted"),
    revoked: t("revoked"),
    expired: t("expired"),
  };
}

function result(status: number, detail?: string): Response {
  const copy: Record<number, string> = {
    400: t("checkYourEntries"),
    401: t("staffSignInRequired"),
    403: t("customerInvitationDenied"),
    404: t("invitationNotFound"),
    405: t("invitationActionUnavailable"),
    409: t("invitationConflict"),
    500: t("invitationInternalError"),
  };
  return page(t("customers"), `<section><p>${e(copy[status] ?? t("invitationServiceUnavailable"))}</p>${
    detail ? `<p role="alert"><code>${e(detail)}</code></p>` : ""}</section>`, status, { parent: { href: "/customers", label: t("backToList") } });
}

// A held provider removal: Core already revoked the invitation; the identity plugin removed nothing.
function heldRemoval(code: string, id: string, session: Session): Response {
  const body = code === "accountVerified"
    ? `<p>${t("cleanupPausedVerified")}</p>
    <p>${t("confirmRemovalHint")}</p>
    ${action(`/customers/${id}/remove`, t("confirmRemoval"), session, true)}`
    : code === "foreignAccount"
      ? `<p>${t("cleanupPausedOtherAccount")}</p>
    <p>${t("resolveAssignmentHint")}</p>`
      : `<p>${t("cleanupPausedPlugin")}</p>
    <p>${t("updatePluginHint")}</p>`;
  return page(t("customers"), `<section>${body}</section>`, 409, { parent: { href: "/customers", label: t("backToList") } });
}

function unknownIdNote() { return t("unknownProviderID"); }
function holdNotes(): Record<string, string> {
  return {
    provider_id_unknown: unknownIdNote(),
    linked_elsewhere: t("linkedElsewhere"),
    verified_account: t("verifiedAccount"),
    foreign_account: t("otherAccount"),
    removal_unguarded: t("outdatedPlugin"),
  };
}

function action(path: string, label: string, session: Session, secondary = false, customer?: string): string {
  const form = `<form method="post" action="${e(path)}"><input type="hidden" name="csrf" value="${e(session.csrf)}"><button type="submit"${secondary ? ' class="secondary"' : ""}>${e(label)}</button></form>`;
  const target = customer ? ` ${t("for")} ${customer}` : "";
  if (path.endsWith("/reconcile")) return confirmation(label,
    t("confirmReconciliation", { target }), form);
  if (path.endsWith("/remove")) return confirmation(label,
    t("confirmProviderRemoval", { target }), form);
  if (path.endsWith("/revoke") && label !== t("checkAgain")) return confirmation(label,
    t("confirmRevocation", { target }), form);
  return form;
}

function view(items: Invitation[], next: string | undefined, session: Session): Response {
  const rows = items.map(item => {
    const cleanup = item.providerCleanup === true && item.cleanupHold !== true;
    const held = item.providerCleanup === true && item.cleanupHold === true;
    const archived = ["joined", "started"].includes(item.state) && item.organizationArchived === true && !item.providerCleanup
      && item.providerRemoved !== true;
    const actions = [
      item.state === "pending" ? action(`/customers/${item.id}/retry`, t("retry"), session) : "",
      ["pending", "invited"].includes(item.state) ? action(`/customers/${item.id}/revoke`, t("revoke"), session, true, item.name) : "",
      // Not confirmed removed yet: revoking again repeats the removal (the sweep also retries).
      cleanup ? action(`/customers/${item.id}/revoke`, t("retryCleanup"), session, false, item.name) : "",
      held && item.holdReason === "provider_id_unknown" ? action(`/customers/${item.id}/reconcile`, t("confirmManualReconciliation"), session, true, item.name)
        : held && item.holdReason === "verified_account" ? action(`/customers/${item.id}/remove`, t("confirmRemoval"), session, true, item.name)
        : held ? action(`/customers/${item.id}/revoke`, t("checkAgain"), session, true, item.name) : "",
      archived ? action(`/customers/${item.id}/revoke`, t("removeAccountFromProvider"), session, true, item.name) : "",
    ].join("");
    const note = held ? holdNotes()[item.holdReason ?? ""] ?? holdNotes().verified_account
      : cleanup && item.cleanupConfirmed === true ? t("removalConfirmedStillPending")
      : cleanup ? t("providerRemovalPending")
      : item.providerRemoved === true ? t("providerRemovalComplete") : "";
    const tone = held || ["revoked", "expired"].includes(item.state) ? "failed"
      : item.state === "started" ? "live" : "building";
    const status = `<span class="sz-badge" data-status="${tone}">${e(states()[item.state] ?? item.state)}</span>`;
    const warning = held ? `<strong>${t("cleanupPaused")}</strong><br>` : "";
    return [
      e(item.name), `<code>${singleLine(item.slug)}</code>`, singleLine(item.email ?? "–"),
      status + (note ? `<small>${warning}${e(note)}</small>` : ""),
      item.organization ? `<a href="/instances?organization=${e(item.organization)}">${t("instances")}</a>` : "–",
      singleLine(date(item.createdAt)), actions || "–",
    ];
  });
  // A fresh key per rendered form. A form that failed stays as an open invitation in the list,
  // where "Erneut versuchen" reuses its stored key, so a reloaded form never strands the slug.
  const key = randomBytes(16).toString("hex");
  const older = next && ID.test(next) ? `<p><a href="/customers?before=${e(next)}">${t("olderInvitations")}</a></p>` : "";
  return page(t("customers"), `<div class="wide-page customers">
    <details data-primary><summary>${t("inviteCustomers")}</summary><form method="post" action="/customers"><input type="hidden" name="csrf" value="${e(session.csrf)}"><input type="hidden" name="operationKey" value="${key}">
      <div class="invite-fields"><div>${helpLabel("customer-name", t("companyName"), t("companyNameHelp"))}<input id="customer-name" name="name" required maxlength="100">
      </div><div>${helpLabel("customer-slug", t("slugInstanceAddress"), t("customerSlugHelp"))}<input id="customer-slug" name="slug" required maxlength="40" pattern="[a-z][a-z0-9\\-]{1,38}[a-z0-9]" spellcheck="false">
      </div><div>${helpLabel("customer-email", t("contactEmail"), t("contactEmailHelp"))}<input id="customer-email" name="email" type="email" required maxlength="200" pattern="[!-?A-~]{1,64}@[!-?A-~]*[.][!-?A-~]*" title="${t("asciiEmailHint")}">
      </div><div>${helpLabel("customer-given", t("firstName"), t("firstNameHelp"))}<input id="customer-given" name="givenName" required maxlength="100">
      </div><div>${helpLabel("customer-family", t("lastName"), t("lastNameHelp"))}<input id="customer-family" name="familyName" required maxlength="100">
      </div></div>
      <p class="notice">${t("customerInvitationHint")}</p>
      <button type="submit">${t("invite")}</button></form></details>
    <section>${helpHeading(t("invitations"), t("invitationListHelp"))}${rows.length
      ? resourceTable([t("company"), t("slug"), t("email"), "Status", t("organization"), t("created"), t("actions")], rows)
      : empty(t("noInvitations"))}${older}</section></div>`, 200, { primary: true });
}

export async function customersPanel(
  config: ConsoleConfig, fetcher: Fetch, request: Request, session: Session,
  checkCsrf: (given: string, expected: string) => boolean,
): Promise<Response> {
  const core = (path: string, method: string, payload?: object) => fetcher(`${config.coreOrigin}/v1/operator/customer-invitations${path}`, {
    method, redirect: "error", signal: AbortSignal.timeout(40_000),
    headers: { authorization: `Bearer ${session.accessToken}`, accept: "application/json", ...(payload ? { "content-type": "application/json" } : {}) },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  const url = new URL(request.url);
  const [, , id, verb, ...rest] = url.pathname.split("/");
  if (request.method === "GET" && id === undefined) {
    const before = url.searchParams.get("before");
    if (before !== null && !ID.test(before)) return result(400);
    const response = await core(before ? `?before=${before}` : "", "GET");
    if (!response.ok) return result(response.status);
    const listed = await response.json() as { items: Invitation[]; next?: string | null };
    return view(listed.items, listed.next ?? undefined, session);
  }
  if (request.method !== "POST") return result(405);
  if (request.headers.get("origin") !== config.origin) return result(403);
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") return result(400);
  const form = await request.formData();
  const text = (name: string) => { const value = form.get(name); return typeof value === "string" ? trimInvitation(value) : ""; };
  const csrf = form.get("csrf");
  if (typeof csrf !== "string" || !checkCsrf(csrf, session.csrf)) return result(403);
  let response: Response;
  if (id === undefined) {
    const input = { name: text("name"), email: text("email"), givenName: text("givenName"), familyName: text("familyName") };
    if (!validInvitationInput(input)) return result(400);
    input.email = input.email.toLowerCase();
    response = await core("", "POST", { operationKey: text("operationKey"), slug: text("slug"), ...input });
  } else if (ID.test(id) && rest.length === 0 && verb === "reconcile") {
    response = await core(`/${id}/reconcile`, "POST");
  } else if (ID.test(id) && rest.length === 0 && (verb === "retry" || verb === "revoke" || verb === "remove")) {
    response = await core(verb === "retry" ? `/${id}/retry` : verb === "remove" ? `/${id}?confirm=verified-account` : `/${id}`,
      verb === "retry" ? "POST" : "DELETE");
  } else {
    return result(404);
  }
  const failure = [202, 409].includes(response.status)
    ? await response.json().catch(() => ({})) as { error?: string; code?: string; failure?: string } : {};
  if (failure.failure === "provider_id_unknown") {
    return page(t("customers"), `<section><p role="alert">${e(unknownIdNote())} (provider_id_unknown).</p>
      <p>${t("reconcileAccountHint")}</p></section>`, 409, { parent: { href: "/customers", label: t("backToList") } });
  }
  // A verified or foreign account, or a plugin without the removal guard, holds the provider removal.
  if (id && ["accountVerified", "foreignAccount", "removalUnguarded"].includes(failure.code ?? "")) {
    return heldRemoval(failure.code ?? "", id, session);
  }
  // 202: revoked, the provider removal is still pending; the list shows it.
  if (response.ok) return new Response(null, { status: 303, headers: { location: "/customers", "cache-control": "no-store" } });
  return result(response.status, failure.error);
}
