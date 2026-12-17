// Customer invitations in the operator panel. Core creates the provider
// organization and account; the Core organization follows the customer's first
// sign-in, the SaaS instance the customer's "Einrichtung starten".
import { randomBytes } from "node:crypto";
import { date } from "../console/account-view.js";
import type { ConsoleConfig, Fetch } from "../console/auth.js";
import { escaping as e, page } from "../console/view.js";

type Session = { accessToken: string; csrf: string };
type Invitation = { id: string; name: string; slug: string; email?: string | null; state: string; organization?: string | null; createdAt: number; expiresAt: number;
  providerCleanup?: boolean; cleanupHold?: boolean; organizationArchived?: boolean };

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
    405: "Diese Aktion gibt es hier nicht.",
    409: "Die Einladung steht im Konflikt mit einer bestehenden, ein Aufruf beim Identitätsanbieter läuft noch, oder die Organisation ist noch aktiv. Prüfe den Eintrag in der Liste.",
    500: "Die Operator-API hat einen internen Fehler gemeldet. Es wurde nichts geändert, was nicht in der Liste steht; versuche es später erneut.",
  };
  return page("Kunden", `<section><p>${e(copy[status] ?? "Der Identitätsanbieter oder die Operator-API ist gerade nicht verfügbar. Die Einladung steht als offen in der Liste; versuche sie dort erneut.")}</p>${
    detail ? `<p role="alert"><code>${e(detail)}</code></p>` : ""}<a href="/customers">Zur Liste</a></section>`, status);
}

function verifiedAccount(id: string, session: Session): Response {
  return page("Kunden", `<section><p>Das eingeladene Konto hat seine E-Mail-Adresse bereits bestätigt. Core entfernt die Organisation beim Identitätsanbieter deshalb nicht automatisch: Sie enthält ein bestätigtes Konto.</p>
    <p>Ist der Kunde bereits angemeldet, archiviere seine Organisation. Soll die Organisation beim Identitätsanbieter trotzdem samt Konto entfernt werden, bestätige das bewusst.</p>
    ${action(`/customers/${id}/remove`, "Bewusst entfernen", session, true)}<a href="/customers">Zur Liste</a></section>`, 409);
}

function action(path: string, label: string, session: Session, secondary = false): string {
  return `<form method="post" action="${e(path)}"><input type="hidden" name="csrf" value="${e(session.csrf)}"><button type="submit"${secondary ? ' class="secondary"' : ""}>${e(label)}</button></form>`;
}

function view(items: Invitation[], next: string | undefined, session: Session): Response {
  const rows = items.map(item => {
    const cleanup = item.providerCleanup === true && item.cleanupHold !== true;
    const held = item.providerCleanup === true && item.cleanupHold === true;
    const archived = ["joined", "started"].includes(item.state) && item.organizationArchived === true && !item.providerCleanup;
    const actions = [
      item.state === "pending" ? action(`/customers/${item.id}/retry`, "Erneut versuchen", session) : "",
      ["pending", "invited"].includes(item.state) ? action(`/customers/${item.id}/revoke`, "Widerrufen", session, true) : "",
      // Not confirmed removed yet: revoking again repeats the removal (the sweep also retries).
      cleanup ? action(`/customers/${item.id}/revoke`, "Bereinigung wiederholen", session) : "",
      held ? action(`/customers/${item.id}/remove`, "Bewusst entfernen", session, true) : "",
      archived ? action(`/customers/${item.id}/revoke`, "Beim Anbieter entfernen", session, true) : "",
    ].join("");
    const note = held ? "Konto bestätigt – nur bewusste Entfernung"
      : cleanup ? "Organisation beim Identitätsanbieter noch nicht entfernt" : "";
    return `<tr><td>${e(item.name)}</td><td><code>${e(item.slug)}</code></td><td>${e(item.email ?? "–")}</td><td>${e(states[item.state] ?? item.state)}${
      note ? `<br><small>${e(note)}</small>` : ""}</td><td>${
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
      <label for="customer-email">E-Mail der Ansprechperson</label><input id="customer-email" name="email" type="email" required maxlength="200">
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
  } else if (ID.test(id) && rest.length === 0 && (verb === "retry" || verb === "revoke" || verb === "remove")) {
    response = await core(verb === "retry" ? `/${id}/retry` : verb === "remove" ? `/${id}?confirm=verified-account` : `/${id}`,
      verb === "retry" ? "POST" : "DELETE");
  } else {
    return result(404);
  }
  // 202: revoked, the provider removal is still pending; the list shows it.
  if (response.ok) return new Response(null, { status: 303, headers: { location: "/customers", "cache-control": "no-store" } });
  const failure = response.status === 409 ? await response.json().catch(() => ({})) as { error?: string; code?: string } : {};
  if (failure.code === "accountVerified" && id) return verifiedAccount(id, session);
  return result(response.status, failure.error);
}
