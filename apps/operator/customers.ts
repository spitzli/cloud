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
    409: "Die Einladung steht im Konflikt mit einer bestehenden, ein Aufruf beim Identitätsanbieter läuft noch, oder der Kunde ist angemeldet und seine Organisation noch nicht archiviert. Prüfe den Eintrag in der Liste.",
    500: "Die Operator-API hat einen internen Fehler gemeldet. Es wurde nichts geändert, was nicht in der Liste steht; versuche es später erneut.",
  };
  return page("Kunden", `<section><p>${e(copy[status] ?? "Der Identitätsanbieter oder die Operator-API ist gerade nicht verfügbar. Die Einladung steht als offen in der Liste; versuche sie dort erneut.")}</p>${
    detail ? `<p role="alert"><code>${e(detail)}</code></p>` : ""}</section>`, status, { parent: { href: "/customers", label: "Zur Liste" } });
}

// A held provider removal: Core already revoked the invitation; the identity plugin removed nothing.
function heldRemoval(code: string, id: string, session: Session): Response {
  const body = code === "accountVerified"
    ? `<p>Beim eingeladenen Konto gibt es Hinweise auf eine Verifizierung oder die Einrichtung der Anmeldung. Die automatische Bereinigung ist angehalten. In Core ist die Einladung bereits widerrufen.</p>
    <p>Bestätige die Entfernung nur, wenn das eingeladene Konto gelöscht werden soll. Die Organisation und andere Konten bleiben erhalten. Die Bestätigung gilt, bis die Entfernung gelungen ist.</p>
    ${action(`/customers/${id}/remove`, "Bewusst entfernen", session, true)}`
    : code === "foreignAccount"
      ? `<p>In der Organisation beim Identitätsanbieter gibt es ein weiteres Konto. Das blockiert die Entfernung des eingeladenen Kontos auch mit Bestätigung. In Core ist die Einladung bereits widerrufen.</p>
    <p>Kläre die Zuordnung manuell in ZITADEL und prüfe die Entfernung danach erneut.</p>`
      : `<p>Das Identitäts-Plugin meldet keinen Entfernungsschutz (ältere Version). Core lässt es deshalb nichts entfernen; die Bereinigung ist angehalten. In Core ist die Einladung bereits widerrufen.</p>
    <p>Aktualisiere das Plugin und prüfe die Entfernung danach erneut.</p>`;
  return page("Kunden", `<section>${body}</section>`, 409, { parent: { href: "/customers", label: "Zur Liste" } });
}

const unknownIdNote = "Anbieter-ID unbekannt – manueller Abgleich in ZITADEL erforderlich";
const holdNotes: Record<string, string> = {
  provider_id_unknown: unknownIdNote,
  linked_elsewhere: "Organisation oder Konto anderweitig verknüpft – Zuordnung prüfen",
  verified_account: "Verifizierung oder Anmeldeeinrichtung erkannt – nur bewusste Entfernung",
  foreign_account: "Weiteres Konto in der Organisation – manuell in ZITADEL klären, dann erneut prüfen",
  removal_unguarded: "Identitäts-Plugin ohne Entfernungsschutz – erst aktualisieren, dann erneut prüfen",
};

function action(path: string, label: string, session: Session, secondary = false, customer?: string): string {
  const form = `<form method="post" action="${e(path)}"><input type="hidden" name="csrf" value="${e(session.csrf)}"><button type="submit"${secondary ? ' class="secondary"' : ""}>${e(label)}</button></form>`;
  const target = customer ? ` für ${customer}` : "";
  if (path.endsWith("/reconcile")) return confirmation(label,
    `Bestätige nur, wenn das eingeladene Konto${target} beim Identitätsanbieter nicht mehr vorhanden ist.`, form);
  if (path.endsWith("/remove")) return confirmation(label,
    `Das eingeladene Konto${target} wird beim Identitätsanbieter entfernt. Die Organisation und andere Konten bleiben erhalten.`, form);
  if (path.endsWith("/revoke") && label !== "Erneut prüfen") return confirmation(label,
    `Die Einladung${target} wird widerrufen. Das zugehörige Konto kann beim Anbieter entfernt werden.`, form);
  return form;
}

function view(items: Invitation[], next: string | undefined, session: Session): Response {
  const rows = items.map(item => {
    const cleanup = item.providerCleanup === true && item.cleanupHold !== true;
    const held = item.providerCleanup === true && item.cleanupHold === true;
    const archived = ["joined", "started"].includes(item.state) && item.organizationArchived === true && !item.providerCleanup
      && item.providerRemoved !== true;
    const actions = [
      item.state === "pending" ? action(`/customers/${item.id}/retry`, "Erneut versuchen", session) : "",
      ["pending", "invited"].includes(item.state) ? action(`/customers/${item.id}/revoke`, "Widerrufen", session, true, item.name) : "",
      // Not confirmed removed yet: revoking again repeats the removal (the sweep also retries).
      cleanup ? action(`/customers/${item.id}/revoke`, "Bereinigung wiederholen", session, false, item.name) : "",
      held && item.holdReason === "provider_id_unknown" ? action(`/customers/${item.id}/reconcile`, "Manuellen Abgleich bestätigen", session, true, item.name)
        : held && item.holdReason === "verified_account" ? action(`/customers/${item.id}/remove`, "Bewusst entfernen", session, true, item.name)
        : held ? action(`/customers/${item.id}/revoke`, "Erneut prüfen", session, true, item.name) : "",
      archived ? action(`/customers/${item.id}/revoke`, "Konto beim Anbieter entfernen", session, true, item.name) : "",
    ].join("");
    const note = held ? holdNotes[item.holdReason ?? ""] ?? holdNotes.verified_account
      : cleanup && item.cleanupConfirmed === true ? "Bewusste Entfernung bestätigt – noch nicht abgeschlossen"
      : cleanup ? "Eingeladenes Konto beim Identitätsanbieter noch nicht entfernt"
      : item.providerRemoved === true ? "Eingeladenes Konto beim Identitätsanbieter nicht mehr vorhanden" : "";
    const tone = held || ["revoked", "expired"].includes(item.state) ? "failed"
      : item.state === "started" ? "live" : "building";
    const status = `<span class="sz-badge" data-status="${tone}">${e(states[item.state] ?? item.state)}</span>`;
    const warning = held ? "<strong>Bereinigung angehalten</strong><br>" : "";
    return [
      e(item.name), `<code>${singleLine(item.slug)}</code>`, singleLine(item.email ?? "–"),
      status + (note ? `<small>${warning}${e(note)}</small>` : ""),
      item.organization ? `<a href="/instances?organization=${e(item.organization)}">Instanzen</a>` : "–",
      singleLine(date(item.createdAt)), actions || "–",
    ];
  });
  // A fresh key per rendered form. A form that failed stays as an open invitation in the list,
  // where "Erneut versuchen" reuses its stored key, so a reloaded form never strands the slug.
  const key = randomBytes(16).toString("hex");
  const older = next && ID.test(next) ? `<p><a href="/customers?before=${e(next)}">Ältere Einladungen</a></p>` : "";
  return page("Kunden", `<div class="wide-page customers">
    <details data-primary><summary>Kunden einladen</summary><form method="post" action="/customers"><input type="hidden" name="csrf" value="${e(session.csrf)}"><input type="hidden" name="operationKey" value="${key}">
      <div class="invite-fields"><div>${helpLabel("customer-name", "Firmenname", "Unter diesem Namen wird die Organisation des Kunden angelegt.")}<input id="customer-name" name="name" required maxlength="100">
      </div><div>${helpLabel("customer-slug", "Kurzname (Adresse der Instanz)", "Der Kurzname wird für die Organisation und die Instanzadresse reserviert. Verwende 3 bis 40 Kleinbuchstaben, Ziffern oder Bindestriche und beginne mit einem Buchstaben.")}<input id="customer-slug" name="slug" required maxlength="40" pattern="[a-z][a-z0-9\\-]{1,38}[a-z0-9]" spellcheck="false">
      </div><div>${helpLabel("customer-email", "E-Mail der Ansprechperson", "An diese Adresse sendet der Identitätsanbieter die Einladung. Bei der ersten Anmeldung übernimmt die Person die Inhaberrolle.")}<input id="customer-email" name="email" type="email" required maxlength="200" pattern="[!-?A-~]{1,64}@[!-?A-~]*[.][!-?A-~]*" title="ASCII-Adresse, Teil vor dem @ höchstens 64 Zeichen">
      </div><div>${helpLabel("customer-given", "Vorname", "Trage den Vornamen für das Benutzerkonto der eingeladenen Person ein.")}<input id="customer-given" name="givenName" required maxlength="100">
      </div><div>${helpLabel("customer-family", "Nachname", "Trage den Familiennamen für dasselbe Benutzerkonto ein.")}<input id="customer-family" name="familyName" required maxlength="100">
      </div></div>
      <p class="notice">Die Ansprechperson erhält eine Einladung des Identitätsanbieters. Bei der ersten Anmeldung wird sie Inhaberin der Organisation; die Instanz entsteht erst, wenn sie die Einrichtung startet. Nicht angenommene Einladungen laufen nach 30 Tagen ab.</p>
      <button type="submit">Einladen</button></form></details>
    <section>${helpHeading("Einladungen", "Hier prüfst du, wer die Einladung angenommen hat und ob die Einrichtung der Instanz schon gestartet wurde.")}${rows.length
      ? resourceTable(["Firma", "Kurzname", "E-Mail", "Status", "Organisation", "Erstellt", "Aktionen"], rows)
      : empty("Keine Einladungen.")}${older}</section></div>`, 200, { primary: true });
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
    return page("Kunden", `<section><p role="alert">${e(unknownIdNote)} (provider_id_unknown).</p>
      <p>Prüfe das eingeladene Konto in ZITADEL. Bestätige den Abgleich erst, wenn dieses Konto nicht mehr vorhanden ist.
      Die Organisation und andere Konten bleiben erhalten. Die Bestätigung selbst löscht nichts.</p></section>`, 409, { parent: { href: "/customers", label: "Zur Liste" } });
  }
  // A verified or foreign account, or a plugin without the removal guard, holds the provider removal.
  if (id && ["accountVerified", "foreignAccount", "removalUnguarded"].includes(failure.code ?? "")) {
    return heldRemoval(failure.code ?? "", id, session);
  }
  // 202: revoked, the provider removal is still pending; the list shows it.
  if (response.ok) return new Response(null, { status: 303, headers: { location: "/customers", "cache-control": "no-store" } });
  return result(response.status, failure.error);
}
