// Offerings and instances in the operator panel. Core authorizes the staff
// identity on every call; reveals need a reason the customer can read.
import { randomBytes } from "node:crypto";
import { date, deletionGrace } from "../console/account-view.js";
import { now, type ConsoleConfig, type Fetch } from "../console/auth.js";
import { fieldLabels, type OfferingField, confirmation, empty, resourceTable, singleLine, escaping as e, help, helpHeading, helpLabel, instanceStates, page, stateBadge, transitional } from "../console/view.js";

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
const visibilities: Record<string, string> = { catalog: "Katalog (Kunden können selbst erstellen)", operator_invite: "Nur auf Einladung des Betreibers" };
const actions: Record<string, string> = { write: "Gesetzt", generate: "Erzeugt", reveal: "Angezeigt", regenerate: "Neu erzeugt" };
const viewerActions: Record<string, string> = { approve: "Betreiberzugriff erlaubt", withdraw: "Betreiberzugriff entzogen", grant: "Zugriff erteilt", revoke: "Zugriff widerrufen", unblock: "Sperre aufgehoben", open: "Geöffnet" };

function viewerSection(detail: Detail, viewer: Viewer | undefined, session: Session): string {
  if (!viewer) return "";
  const who = (item: ViewerEntry) => item.operator ? `Staff <code>${e(item.staffSubject ?? "")}</code>${item.reason ? ` · Grund: ${e(item.reason)}` : ""}${item.expiresAt ? ` · bis ${e(date(item.expiresAt))}` : ""}`
    : `Konto <code>${e(item.actor ?? item.principal ?? "")}</code>`;
  const base = `/instances/${e(detail.id)}/viewer`;
  const usable = viewer.enabled && viewer.operatorAccess;
  const actions = usable ? `<form method="post" action="${base}/open">${csrfField(session)}<button type="submit">Datenbank öffnen</button></form>
    <details><summary>Zugriff mit Begründung beantragen</summary><form method="post" action="${base}/grant">${csrfField(session)}
      <p class="warning" role="note"><strong>Der Kunde sieht diesen Zugriff.</strong> Begründung, Zeitpunkt und dein Staff-Konto erscheinen im Viewer-Protokoll der Instanz. Der Zugriff endet nach acht Stunden; jedes Öffnen verlangt eine frische Anmeldung mit zweitem Faktor.</p>
      ${helpLabel("viewer-reason", "Begründung", "Beschreibe, wofür du den Datenbankzugriff brauchst. Die Kundenorganisation sieht die Begründung im Viewer-Protokoll.")}<textarea id="viewer-reason" name="reason" required maxlength="500" rows="3"></textarea>
      <button type="submit">Zugriff erteilen</button></form></details>
    ${confirmation("Eigenen Zugriff zurückgeben", "Dein Zugriff auf die Datenbank endet.", `<form method="post" action="${base}/revoke">${csrfField(session)}<button type="submit" class="secondary">Eigenen Zugriff zurückgeben</button></form>`)}`
    : `<p class="notice">${viewer.enabled ? "Die Kundenorganisation hat keinen Betreiberzugriff erlaubt." : "Für diese Instanz ist kein Viewer verfügbar."}</p>`;
  const events = viewer.events.map(event => `<tr><td>${singleLine(date(event.at ?? 0))}</td><td>${e(viewerActions[event.action ?? ""] ?? event.action ?? "")}</td><td>${who(event)}</td><td><code>${e(event.requestId ?? "")}</code></td></tr>`).join("");
  return `<section>${helpHeading("Datenbank-Viewer", "Hat die Kundenorganisation den Zugriff erlaubt, kannst du mit Begründung bis zu acht Stunden lesend auf die Datenbank zugreifen.")}<p class="notice">Nur lesend, auf der eigenen Adresse der Instanz, mit einmaligem Zugang. Nie für SaaS-Angebote.</p>${actions}
    <h3>Offene Zugriffe</h3>${viewer.grants.length ? `<ul>${viewer.grants.map(grant => `<li>${who(grant)}</li>`).join("")}</ul>` : "<p>Keine.</p>"}
    <h3>Viewer-Protokoll</h3>${events ? `<div class="table-scroll" tabindex="0"><table><thead><tr><th scope="col">Zeitpunkt</th><th scope="col">Aktion</th><th scope="col">Durch</th><th scope="col">Anfrage-ID</th></tr></thead><tbody>${events}</tbody></table></div>` : "<p>Noch keine Ereignisse.</p>"}</section>`;
}

export function isOfferingsPath(path: string): boolean {
  return /^\/(offerings|instances)(\/|$)/.test(path);
}

function result(status: number, back: string, detail?: string): Response {
  const copy: Record<number, string> = {
    400: "Prüfe die Eingaben.",
    401: "Melde dich erneut mit deinem Staff-Konto an.",
    403: "Dieses Konto oder die Feldrichtlinie erlaubt den Vorgang nicht.",
    404: "Der Eintrag wurde nicht gefunden.",
    409: "Der Vorgang steht im Konflikt mit dem aktuellen Zustand.",
    413: "Die Spezifikation ist zu groß.",
  };
  return page("Angebote und Instanzen", `<section><p>${e(copy[status] ?? "Die Operator-API ist gerade nicht verfügbar.")}</p>${
    detail ? `<p role="alert"><code>${e(detail)}</code></p>` : ""}</section>`, status, { parent: { href: back, label: "Zurück" } });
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
const editErrors: Record<string, string> = {
  offeringVersion: "Das Angebot wurde inzwischen geändert. Prüfe die aktuellen Werte und speichere erneut.",
  saasPlanActive: "Deaktiviere zuerst den SaaS-Plan oder aktiviere den SaaS-Modus beim neuen Angebot.",
  saasPlan: "Aktiviere zuerst einen SaaS-Plan.",
  saasPlanMismatch: "Aktiviere zuerst eine Revision, die den aktiven SaaS-Plan verwendet.",
  instanceSecrets: "Im Konfigurationsdienst fehlt der Schlüsselbund für Instanzgeheimnisse (instance_secrets).",
  saasViewer: "Eine Revision enthält den Datenbank-Viewer. Wähle ein Angebot ohne Viewer in allen Revisionen.",
};

function editDrawer(offering: Offering, session: Session, draft?: EditDraft): string {
  const values = draft && draft.version === offering.version ? draft : offering;
  const code = draft && draft.version !== offering.version ? "offeringVersion" : draft?.code;
  return `<details${draft ? " open" : ""}><summary>Angebot bearbeiten</summary>
    <form method="post" action="/offerings/${e(offering.id)}/edit">${csrfField(session)}
      <input type="hidden" name="expectedVersion" value="${e(offering.version)}">
      ${code ? `<p role="alert">${e(editErrors[code] ?? "Das Angebot konnte nicht gespeichert werden.")}</p>` : ""}
      <p class="notice">Kurzname: <code>${e(offering.slug)}</code> · Bestehende Instanzen bleiben unverändert.</p>
      <label>Name<input name="name" required maxlength="100" value="${e(values.name)}"></label>
      <label>Sichtbarkeit<select name="visibility">${Object.entries(visibilities).map(([value, text]) =>
        `<option value="${value}"${values.visibility === value ? " selected" : ""}>${e(text)}</option>`).join("")}</select></label>
      <label class="check"><input type="checkbox" name="saasMode" value="true"${values.saasMode ? " checked" : ""}> SaaS-Modus für neue Organisationen</label>
      <p class="notice">Beim Aktivieren ersetzt dieses Angebot das bisherige SaaS-Angebot. Keine Revision darf den Datenbank-Viewer enthalten. Deaktiviere vor dem Abschalten ohne Ersatz zuerst den SaaS-Plan.</p>
      <button type="submit">Änderungen speichern</button>
    </form></details>`;
}

function offeringsView(offerings: Offering[], session: Session, draft?: { offering: string; spec: string; error: string }, edit?: EditDraft): Response {
  const cards = offerings.map(offering => {
    const revisions = offering.revisions.map(revision => `<tr><td>${e(revision.revision)}</td><td><code>${e(revision.plan)}</code></td><td>${e(deletionGrace(revision.deleteGraceSeconds))}</td><td>${
      revision.revision === offering.activeRevision ? '<span class="sz-badge" data-status="live" data-state="ready">Aktiv</span>' : revision.approved ? "Freigegeben" : "Entwurf"}</td><td>${
      revision.revision === offering.activeRevision ? "" : confirmation(
        revision.approved ? "Aktivieren" : "Freigeben und aktivieren",
        `${offering.name} · Revision ${revision.revision} wird für neue Instanzen verwendet.`,
        `<form method="post" action="/offerings/${e(offering.id)}/revisions/${e(revision.revision)}/activate">${csrfField(session)}<button type="submit">${revision.approved ? "Aktivieren" : "Freigeben und aktivieren"}</button></form>`,
      )}</td></tr>`).join("");
    const failed = draft?.offering === offering.id ? draft : undefined;
    return `<section id="offering-${e(offering.id)}">${helpHeading(offering.name, "Hier verwaltest du die Versionen des Angebots. Die aktive Revision gilt für neue Instanzen, bestehende behalten ihre bisherige Revision.")}<dl><dt>Kurzname</dt><dd><code>${e(offering.slug)}</code></dd><dt>Sichtbarkeit</dt><dd>${e(visibilities[offering.visibility] ?? offering.visibility)}</dd>
      <dt>SaaS-Modus</dt><dd>${offering.saasMode ? "Ja – neue Organisationen erhalten automatisch eine Instanz" : "Nein"}</dd><dt>Angebots-ID</dt><dd><code>${e(offering.id)}</code></dd></dl>
      ${editDrawer(offering, session, edit?.id === offering.id ? edit : undefined)}
      ${revisions ? `<div class="table-scroll" tabindex="0"><table><caption class="notice">Revisionen</caption><thead><tr><th scope="col">Revision</th><th scope="col">Plan</th><th scope="col">Löschfrist</th><th scope="col">Status</th><th scope="col"><span class="notice">Aktion</span></th></tr></thead><tbody>${revisions}</tbody></table></div>` : "<p>Noch keine Revision.</p>"}
      <p><a href="/instances?offering=${encodeURIComponent(offering.slug)}">Instanzen dieses Angebots</a></p>
      <details${failed ? " open" : ""}><summary>Revision hinzufügen</summary><form method="post" action="/offerings/${e(offering.id)}/revisions" enctype="multipart/form-data">${csrfField(session)}
        ${failed ? `<p role="alert"><strong>Core hat die Spezifikation abgelehnt:</strong> <code>${e(failed.error)}</code></p>` : ""}
        ${helpLabel("spec-" + offering.id, "Spezifikation (YAML oder JSON)", "Beschreibe die neue Revision mit ihrem Plan, den Eingabefeldern und optionalen Regeln wie der Löschfrist.")}<textarea id="spec-${e(offering.id)}" name="spec" rows="14" spellcheck="false">${e(failed?.spec ?? "")}</textarea>
        ${helpLabel("file-" + offering.id, "Oder Datei hochladen", "Eine nicht leere YAML- oder JSON-Datei hat Vorrang vor dem eingefügten Text.")}<input id="file-${e(offering.id)}" type="file" name="file" accept=".yaml,.yml,.json,application/json,application/yaml,text/yaml">
        <p class="notice">Mit <code>lifecycle: { delete_grace: 86400 }</code> legst du die Löschfrist in Sekunden fest. Ohne Angabe gilt der Standard der Installation.</p>
        <p class="notice">Neue Revisionen sind erst nach der Freigabe für neue Instanzen sichtbar. Bestehende Instanzen behalten ihre Revision.</p>
        <button type="submit">Revision prüfen und speichern</button></form></details></section>`;
  }).join("");
  const styleNonce = cards ? randomBytes(16).toString("base64") : undefined;
  const editor = styleNonce ? `<script src="/editor.js" nonce="${styleNonce}" defer></script>` : "";
  return page("Angebote", `<div class="wide-page">${cards || empty("Es gibt noch keine Angebote.")}
    <details data-primary><summary>Angebot erstellen</summary><form method="post" action="/offerings">${csrfField(session)}
      ${helpLabel("offering-name", "Name", "Gib dem Angebot einen verständlichen Namen. Die Instanz kann je nach Revision einen eigenen Anzeigenamen haben.")}<input id="offering-name" name="name" required maxlength="100">
      ${helpLabel("offering-slug", "Kurzname", "Der Kurzname kennzeichnet das Angebot zum Beispiel im Instanzfilter. Verwende Kleinbuchstaben, Ziffern und Bindestriche.")}<input id="offering-slug" name="slug" required maxlength="48" pattern="[a-z0-9](?:[a-z0-9\\-]{0,46}[a-z0-9])?" spellcheck="false">
      ${helpLabel("offering-visibility", "Sichtbarkeit", "Lege fest, ob Kunden selbst Instanzen aus dem Katalog erstellen können oder eine Einladung brauchen.")}<select id="offering-visibility" name="visibility">${Object.entries(visibilities).map(([value, text]) => `<option value="${value}">${e(text)}</option>`).join("")}</select>
      <div class="help-label"><label class="check"><input type="checkbox" name="saasMode" value="true"> SaaS-Modus: jede neue Organisation erhält eine Instanz (höchstens ein Angebot)</label>${help("SaaS-Modus", "Dieses Angebot liefert die Instanz für neue Organisationen. Eingeladene Kunden starten die Einrichtung nach der Anmeldung selbst.")}</div>
      <button type="submit">Angebot erstellen</button></form></details></div>${editor}`, 200, { primary: true, styleNonce });
}

const unboundBadge = ' <span class="sz-badge" data-status="failed" data-state="paused">Zuordnung unterbrochen</span>';

function instancesView(items: Instance[], next: string | undefined, offerings: Offering[], query: URLSearchParams): Response {
  const selected = (name: string, value: string) => query.get(name) === value ? " selected" : "";
  const filters = `<form method="get" action="/instances" class="actions">
    <div class="filter">${helpLabel("filter-state", "Status", "Zeige nur Instanzen im gewählten Betriebszustand an, etwa während der Bereitstellung.")}<select id="filter-state" name="state"><option value="">Alle</option>${Object.entries(instanceStates).map(([value, text]) => `<option value="${value}"${selected("state", value)}>${e(text)}</option>`).join("")}</select></div>
    <div class="filter">${helpLabel("filter-offering", "Angebot", "Zeige nur Instanzen des gewählten Angebots an, unabhängig von ihrer Revision.")}<select id="filter-offering" name="offering"><option value="">Alle</option>${offerings.map(item => `<option value="${e(item.slug)}"${selected("offering", item.slug)}>${e(item.name)}</option>`).join("")}</select></div>
    ${query.get("organization") ? `<input type="hidden" name="organization" value="${e(query.get("organization") ?? "")}">` : ""}
    <button type="submit" class="secondary">Filtern</button></form>${query.get("organization") ? `<p>Gefiltert nach Organisation <code>${e(query.get("organization") ?? "")}</code> · <a href="/instances">Filter entfernen</a></p>` : ""}`;
  const bySlug = new Map(offerings.map(offering => [offering.slug, offering]));
  const displayName = (item: Instance) => {
    const offering = bySlug.get(item.offering);
    const revision = offering?.revisions.find(entry => entry.revision === item.revision);
    return revision?.spec.branding?.display_name || offering?.name || item.offering;
  };
  const rows = items.map(item => [
    `<a href="/instances/${e(item.id)}">${singleLine(item.slug)}</a>`,
    `<a href="/instances?organization=${e(item.organization)}">${e(item.organizationName)}</a>`,
    `${singleLine(displayName(item))} · ${e(item.revision)}`, stateBadge(item.state) + (item.bound ? "" : unboundBadge),
    e(item.progress ?? "–"), `${e(item.observedGeneration)}/${e(item.desiredGeneration)}`,
  ]);
  const more = next && ID.test(next) ? (() => { const q = new URLSearchParams(query); q.set("after", next); return `<p><a href="/instances?${e(q.toString())}">Weitere anzeigen</a></p>`; })() : "";
  return page("Instanzen", `<div class="wide-page"><section>${helpHeading("Filter", "Kombiniere Status und Angebot, um die Liste einzugrenzen. Ein vorhandener Organisationsfilter bleibt dabei aktiv.")}${filters}</section>
    <section>${helpHeading("Instanzübersicht", "Öffne über den Kurznamen die Details. Die Spalte „Generation“ zeigt den angewendeten und den angeforderten Stand.")}${rows.length
    ? resourceTable(["Kurzname", "Organisation", "Angebot · Revision", "Status", "Fortschritt", "Generation"], rows)
    : empty("Keine Instanzen für diese Auswahl.", true)}${more}</section></div>`, 200, items.some(item => transitional(item.state)) ? { refresh: 10 } : {});
}

function detailView(detail: Detail, session: Session, viewer?: Viewer): Response {
  const nameOf = fieldLabels(detail.spec);
  const operatorPolicy = (field: string) => detail.spec.fields?.find(item => item.id === field && item.secret)?.operator
    ?? detail.spec.generated?.find(item => item.id === field)?.operator;
  const values = Object.entries(detail.values);
  const secrets = detail.secrets.map(secret => {
    const allowed = operatorPolicy(secret.field) === "reveal_with_reason" && detail.state !== "deleted" && detail.bound;
    return `<div class="iam-row"><strong>${nameOf(secret.field)}</strong> <span class="notice">${secret.origin === "generated" ? "Erzeugt" : "Vom Kunden gesetzt"} · Revision ${e(secret.revision)}${secret.revealed ? " · vom Kunden angezeigt" : ""}</span>${
      allowed ? `<details><summary>Mit Begründung anzeigen</summary><form method="post" action="/instances/${e(detail.id)}/secrets/${e(secret.field)}/reveal">${csrfField(session)}
        <p class="warning" role="note"><strong>Der Kunde sieht diesen Zugriff.</strong> Begründung, Zeitpunkt und dein Staff-Konto erscheinen im Geheimnis-Protokoll der Instanz.</p>
        ${helpLabel("reason-" + secret.field, "Begründung", "Erkläre, wofür du diesen Wert benötigst. Der Kunde sieht deine Begründung und dein Staff-Konto im Protokoll.")}<textarea id="reason-${e(secret.field)}" name="reason" required maxlength="500" rows="3"></textarea>
        <button type="submit">Wert anzeigen</button></form></details>` : `<p class="notice">${detail.bound ? "Die Feldrichtlinie erlaubt dem Betreiber keine Anzeige." : "Anzeigen sind gesperrt, solange die Zuordnung unterbrochen ist."}</p>`}</div>`;
  }).join("");
  const events = detail.events.map(event => `<tr><td>${singleLine(date(event.at))}</td><td>${nameOf(event.field)}</td><td>${e(actions[event.action] ?? event.action)}</td><td>${
    event.operator ? `Staff <code>${e(event.staffSubject ?? "")}</code> · Grund: ${e(event.reason ?? "")}` : event.actor ? `Konto <code>${e(event.actor)}</code>` : "System"}</td><td><code>${e(event.requestId)}</code></td></tr>`).join("");
  return page(detail.slug, `<div class="wide-page">
    ${detail.bound ? "" : `<section class="warning" role="alert"><p><strong>Zuordnung unterbrochen.</strong> Das Projekt liegt nicht mehr in einem Arbeitsbereich dieser Organisation. Kunde, Runner und Anzeigen erreichen die Instanz nicht, bis die Zuordnung wiederhergestellt ist.</p></section>`}
    <section>${helpHeading("Status", "Hier siehst du, wie weit die Bereitstellung oder Löschung ist und zu welchem Projekt die Instanz gehört.")}<dl><dt>Status</dt><dd>${stateBadge(detail.state)}${detail.bound ? "" : unboundBadge}</dd><dt>Fortschritt</dt><dd>${e(detail.progress ?? "–")}</dd>
      <dt>Generation ${help("Generation", "Die erste Zahl zeigt den bereits angewendeten Stand, die zweite den angeforderten. Stimmen sie überein, ist der angeforderte Stand erreicht.")}</dt><dd>${e(detail.observedGeneration)} von ${e(detail.desiredGeneration)} angewendet</dd><dt>Adresse</dt><dd>${e(detail.address)}</dd>
      <dt>Organisation</dt><dd><a href="/instances?organization=${e(detail.organization)}">${e(detail.organizationName)}</a> · <code>${e(detail.organizationSlug)}</code> · <code>${e(detail.organization)}</code></dd>
      <dt>Projekt</dt><dd><code>${e(detail.project)}</code></dd><dt>Angebot</dt><dd>${e(detail.spec.branding?.display_name || detail.offeringName)} · Revision ${e(detail.revision)}</dd>
      ${detail.deleteGraceSeconds === undefined ? "" : `<dt>Löschfrist ${help("Löschfrist", "So lange lässt sich eine angeforderte Löschung noch abbrechen.")}</dt><dd>${e(deletionGrace(detail.deleteGraceSeconds))}</dd>`}
      ${detail.state === "deleting" && typeof detail.deleteAfter === "number" ? `<dt>Löschung ab ${help("Löschung ab", "Ab diesem Zeitpunkt kann die endgültige Löschung beginnen.")}</dt><dd>${e(date(detail.deleteAfter))}</dd>` : ""}
      <dt>Instanz-ID</dt><dd><code>${e(detail.id)}</code></dd><dt>Erstellt</dt><dd>${e(date(detail.createdAt))}</dd></dl>
      ${transitional(detail.state) ? '<p class="notice" role="status" hidden data-refresh-status>Automatische Aktualisierung alle 10 Sekunden.</p>' : ""}</section>
    <section>${helpHeading("Werte", "Hier siehst du die Einstellungen der Instanz, die das Angebot nicht als geheim kennzeichnet.")}${values.length ? `<dl>${values.map(([key, value]) => `<dt>${nameOf(key)}</dt><dd>${e(String(value))}</dd>`).join("")}</dl>` : "<p>Keine nicht geheimen Werte gesetzt.</p>"}</section>
    <section>${helpHeading("Geheimnisse", "Hier prüfst du, welche vertraulichen Werte gespeichert sind und woher sie stammen. Die Feldrichtlinie bestimmt, ob du einen Wert anzeigen darfst.")}${secrets || "<p>Keine Geheimnisse gespeichert.</p>"}</section>
    <section>${helpHeading("Geheimnis-Protokoll", "Hier siehst du, wer wann ein Geheimnis gesetzt, erzeugt oder angezeigt hat. Über die Anfrage-ID kannst du den Vorgang zuordnen.")}${events ? `<div class="table-scroll" tabindex="0"><table><thead><tr><th scope="col">Zeitpunkt</th><th scope="col">Feld</th><th scope="col">Aktion</th><th scope="col">Durch</th><th scope="col">Anfrage-ID</th></tr></thead><tbody>${events}</tbody></table></div>` : "<p>Noch keine Ereignisse.</p>"}</section>
    ${viewerSection(detail, viewer, session)}</div>`,
  200, { parent: { href: "/instances", label: "Zu den Instanzen" }, refresh: transitional(detail.state) ? 10 : undefined });
}

// A login that just happened and still has no usable evidence would only repeat:
// explain the cause instead of offering another login.
const STEP_UP_FRESH_SECONDS = 120;

function stepUpUnavailable(instance: string, cause: string): Response {
  return page("Anzeige nicht möglich", `<section class="warning" role="alert"><p><strong>Die Anmeldung kann die Anzeige nicht bestätigen.</strong> ${cause}</p>
    <p>Eine weitere Anmeldung ändert daran nichts. Wende dich an die Verwaltung des Identitätsanbieters.</p></section>`, 403, { parent: { href: `/instances/${instance}`, label: "Zur Instanz" } });
}

const stepUpCauses = {
  missing: "Der Identitätsanbieter hat bei der Anmeldung kein ID-Token geliefert (Scope <code>openid</code> fehlt?).",
  oversized: "Das ID-Token des Identitätsanbieters ist zu groß, um es als Bestätigung zu speichern (höchstens etwa 5,6 KB). Reduziere die Claims im ID-Token des Operator-Clients.",
  rejected: "Core hat die frische Anmeldung nicht akzeptiert. Nötig sind ein ID-Token des Operator-Clients (<code>azp</code>) und ein zweiter Faktor (<code>amr</code>, etwa <code>mfa</code>). Prüfe die MFA-Einrichtung deines Staff-Kontos.",
} as const;

// Break-glass reveals need a fresh multi-factor login; its ID token is the evidence Core checks.
function reauthenticate(instance: string): Response {
  return page("Erneut anmelden", `<section class="warning" role="alert"><p><strong>Für die Anzeige ist eine frische Anmeldung mit zweitem Faktor nötig.</strong> Die Bestätigung gilt zehn Minuten.</p>
    <a href="/login?next=${e(encodeURIComponent(`/instances/${instance}`))}">Erneut anmelden</a></section>`, 403, { parent: { href: `/instances/${instance}`, label: "Zur Instanz" } });
}

function revealedView(instance: string, field: string, value: string): Response {
  return page("Geheimnis anzeigen", `<section class="warning" role="alert"><p><strong>Der Zugriff ist protokolliert und für den Kunden sichtbar.</strong> Verwende den Wert nur für den angegebenen Zweck und speichere ihn nicht.</p>
    ${helpLabel("secret", field, "Hier siehst du den vertraulichen Wert für den angegebenen Zweck. Du kannst ihn in dieser Ansicht nur lesen.")}<input id="secret" value="${e(value)}" readonly autocomplete="off" spellcheck="false">
    <button type="button" data-copy="secret">Kopieren</button></section>`, 200, { copy: true, parent: { href: `/instances/${instance}`, label: "Zur Instanz" } });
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
      const [response, offerings] = await Promise.all([core(`/instances?${query}`), list()]);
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
      const viewer = offersViewer ? await core(`/instances/${parts[1]}/viewer`) : undefined;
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
      if (spec === undefined || spec === null || typeof spec !== "object") return rejected("Weder gültiges YAML noch JSON.");
      const response = await core(`/offerings/${offering}/revisions`, { spec });
      if (response.status === 400) {
        const failure = await response.json().catch(() => ({})) as { error?: string; detail?: string };
        return rejected([failure.error, failure.detail].filter(Boolean).join(": ") || "Ungültige Spezifikation.");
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
      if (stepUp?.problem) return stepUpUnavailable(instance, stepUpCauses[stepUp.problem]);
      if (!stepUp?.idToken) return reauthenticate(instance);
      const response = await core(`/instances/${instance}/viewer/grant`, { reason }, { "x-spitzli-step-up": stepUp.idToken });
      if (response.status === 403 && (await response.clone().json().catch(() => ({})) as { code?: string }).code === "reauthenticate") {
        return now() - stepUp.issued < STEP_UP_FRESH_SECONDS ? stepUpUnavailable(instance, stepUpCauses.rejected) : reauthenticate(instance);
      }
      return done(response, back);
    }
    if (parts[3] === "revoke") return done(await core(`/instances/${instance}/viewer/grant`, undefined, {}, "DELETE"), back);
    if (parts[3] === "open") {
      // Top-level navigation to the view origin with a one-time ticket; never a frame here.
      if (stepUp?.problem) return stepUpUnavailable(instance, stepUpCauses[stepUp.problem]);
      if (!stepUp?.idToken) return reauthenticate(instance);
      const response = await core(`/instances/${instance}/viewer/ticket`, {}, { "x-spitzli-step-up": stepUp.idToken });
      if (response.status === 403 && (await response.clone().json().catch(() => ({})) as { code?: string }).code === "reauthenticate") {
        return now() - stepUp.issued < STEP_UP_FRESH_SECONDS ? stepUpUnavailable(instance, stepUpCauses.rejected) : reauthenticate(instance);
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
    if (stepUp?.problem) return stepUpUnavailable(instance, stepUpCauses[stepUp.problem]);
    if (!stepUp?.idToken) return reauthenticate(instance);
    const response = await core(`/instances/${instance}/secrets/${field}/reveal`, { reason }, { "x-spitzli-step-up": stepUp.idToken });
    if (response.status === 403 && (await response.clone().json().catch(() => ({})) as { code?: string }).code === "reauthenticate") {
      return now() - stepUp.issued < STEP_UP_FRESH_SECONDS ? stepUpUnavailable(instance, stepUpCauses.rejected) : reauthenticate(instance);
    }
    if (!response.ok) return result(response.status, back);
    const revealed = await response.json() as { value?: unknown };
    return typeof revealed.value === "string" ? revealedView(instance, field, revealed.value) : result(503, back);
  }
  return result(404, back);
}
