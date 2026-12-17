// Customer invitations in the operator panel. Core creates the provider
// organization and account; the Core organization follows the customer's first
// sign-in, the SaaS instance the customer's "Einrichtung starten".
import { randomBytes } from "node:crypto";
import { date } from "../console/account-view.js";
import type { ConsoleConfig, Fetch } from "../console/auth.js";
import { escaping as e, page } from "../console/view.js";

type Session = { accessToken: string; csrf: string };
type Invitation = { id: string; name: string; slug: string; email?: string | null; state: string; organization?: string | null; createdAt: number; expiresAt: number; providerCleanup?: boolean };

const ID = /^[1-9][0-9]{0,18}$/;

const states: Record<string, string> = {
  pending: "Identitätsanbieter unbestätigt – erneut versuchen",
  invited: "Eingeladen",
  joined: "Angemeldet, Einrichtung offen",
  started: "Einrichtung gestartet",
  revoked: "Widerrufen",
  expired: "Abgelaufen",
};

function result(status: number, detail?: string): Response {
  const copy: Record<number, string> = {
    400: "Prüfe die Eingaben.",
    401: "Melde dich erneut mit deinem Staff-Konto an.",
    403: "Dieses Konto darf keine Kunden einladen.",
    404: "Die Einladung oder Kundeneinladungen für diese Installation gibt es nicht.",
    409: "Die Einladung steht im Konflikt mit einer bestehenden. Eine offene Einladung mit diesem Kurznamen versuchst du in der Liste erneut oder widerrufst sie dort.",
  };
  return page("Kunden", `<section><p>${e(copy[status] ?? "Der Identitätsanbieter oder die Operator-API ist gerade nicht verfügbar. Die Einladung steht als offen in der Liste; versuche sie dort erneut.")}</p>${
    detail ? `<p role="alert"><code>${e(detail)}</code></p>` : ""}<a href="/customers">Zur Liste</a></section>`, status);
}

function action(path: string, label: string, session: Session, secondary = false): string {
  return `<form method="post" action="${e(path)}"><input type="hidden" name="csrf" value="${e(session.csrf)}"><button type="submit"${secondary ? ' class="secondary"' : ""}>${e(label)}</button></form>`;
}

function view(items: Invitation[], next: string | undefined, session: Session): Response {
  const rows = items.map(item => {
    const cleanup = item.state === "revoked" && item.providerCleanup === true;
    const actions = [
      item.state === "pending" ? action(`/customers/${item.id}/retry`, "Erneut versuchen", session) : "",
      ["pending", "invited", "expired"].includes(item.state) ? action(`/customers/${item.id}/revoke`, "Widerrufen", session, true) : "",
      // The provider organization of a revoked invitation is not confirmed removed yet; revoking again repeats the removal.
      cleanup ? action(`/customers/${item.id}/revoke`, "Bereinigung wiederholen", session) : "",
    ].join("");
    return `<tr><td>${e(item.name)}</td><td><code>${e(item.slug)}</code></td><td>${e(item.email ?? "–")}</td><td>${e(states[item.state] ?? item.state)}${
      cleanup ? "<br><small>Organisation beim Identitätsanbieter noch nicht entfernt</small>" : ""}</td><td>${
      item.organization ? `<a href="/instances?organization=${e(item.organization)}">Instanzen</a>` : "–"}</td><td>${e(date(item.createdAt))}</td><td>${actions}</td></tr>`;
  }).join("");
  // A fresh key per rendered form. A form that failed stays as an open invitation in the list,
  // where "Erneut versuchen" reuses its stored key, so a reloaded form never strands the slug.
  const key = randomBytes(16).toString("hex");
  const older = next && ID.test(next) ? `<p><a href="/customers?before=${e(next)}">Ältere Einladungen</a></p>` : "";
  return page("Kunden", `<div class="wide-page"><nav><a href="/setup">Zur Installation</a><a href="/offerings">Angebote</a><a href="/instances">Instanzen</a></nav>
    <section><h2>Kunden einladen</h2><form method="post" action="/customers"><input type="hidden" name="csrf" value="${e(session.csrf)}"><input type="hidden" name="operationKey" value="${key}">
      <label for="customer-name">Firmenname</label><input id="customer-name" name="name" required maxlength="100">
      <label for="customer-slug">Kurzname (Adresse der Instanz)</label><input id="customer-slug" name="slug" required maxlength="40" pattern="[a-z][a-z0-9\\-]{1,38}[a-z0-9]" spellcheck="false">
      <label for="customer-email">E-Mail der Ansprechperson</label><input id="customer-email" name="email" type="email" required maxlength="254">
      <label for="customer-given">Vorname</label><input id="customer-given" name="givenName" required maxlength="100">
      <label for="customer-family">Nachname</label><input id="customer-family" name="familyName" required maxlength="100">
      <p class="notice">Die Ansprechperson erhält eine Einladung des Identitätsanbieters. Bei der ersten Anmeldung wird sie Inhaberin der Organisation; die Instanz entsteht erst, wenn sie die Einrichtung startet. Nicht angenommene Einladungen laufen nach 30 Tagen ab.</p>
      <button type="submit">Einladen</button></form></section>
    <section><h2>Einladungen</h2>${rows ? `<div class="table-scroll"><table><thead><tr><th scope="col">Firma</th><th scope="col">Kurzname</th><th scope="col">E-Mail</th><th scope="col">Status</th><th scope="col">Organisation</th><th scope="col">Erstellt</th><th scope="col">Aktionen</th></tr></thead><tbody>${rows}</tbody></table></div>` : "<p>Keine Einladungen.</p>"}${older}</section></div>`);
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
  const text = (name: string) => { const value = form.get(name); return typeof value === "string" ? value.trim() : ""; };
  const csrf = form.get("csrf");
  if (typeof csrf !== "string" || !checkCsrf(csrf, session.csrf)) return result(403);
  let response: Response;
  if (id === undefined) {
    response = await core("", "POST", {
      operationKey: text("operationKey"), name: text("name"), slug: text("slug"), email: text("email"),
      givenName: text("givenName"), familyName: text("familyName"),
    });
  } else if (ID.test(id) && rest.length === 0 && (verb === "retry" || verb === "revoke")) {
    response = await core(verb === "retry" ? `/${id}/retry` : `/${id}`, verb === "retry" ? "POST" : "DELETE");
  } else {
    return result(404);
  }
  if (response.ok) return new Response(null, { status: 303, headers: { location: "/customers", "cache-control": "no-store" } });
  return result(response.status, response.status === 409 ? (await response.json().catch(() => ({})) as { error?: string }).error : undefined);
}
