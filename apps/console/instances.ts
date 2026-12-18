// Organization instances in the Console. Everything is driven by the offering
// specification; Core enforces membership, project IAM and per-field policy.
import { date, deletionGrace, more, type Organization, type Page, type Project, type Workspace } from "./account-view.js";
import { fieldLabel, fieldLabels, type OfferingField, confirmation, empty, resourceTable, singleLine, escaping as e, fail, go, id, page, stateBadge, transitional } from "./view.js";

type Core = (path: string, method?: string, data?: object) => Promise<Response>;
type FieldType = "uuid" | "text" | "url" | "email" | "bool" | "int";
type SpecField = OfferingField & { type: FieldType; secret?: boolean; edit: string[]; reveal?: string };
type SpecGenerated = OfferingField & { reveal?: string };
type Spec = { fields: SpecField[]; generated?: SpecGenerated[]; tools?: { id: string }[]; branding?: { display_name?: string | null } };
type Offering = { slug: string; name: string; revision: number; deleteGraceSeconds?: number; spec: Spec };
type Secret = { field: string; origin: string; revision: number; revealed: boolean };
type Instance = {
  id: string; organization: string; project: string; offering: string; offeringName?: string; revision: number; slug: string; state: string;
  desiredGeneration: number; observedGeneration: number; progress?: string; address: string; createdAt: number; deleteGraceSeconds?: number; deleteAfter?: number;
};
type Receipt = { id: string; state: string; desiredGeneration: number };
type Detail = Instance & { spec: Spec; values: Record<string, unknown>; secrets: Secret[] };
type SecretEvent = { id: string; field: string; action: string; actor?: string; operator: boolean; reason?: string; requestId: string; at: number };
type ViewerGrant = { id: string; principal?: string | null; operator: boolean; staffSubject?: string | null; reason?: string | null; createdAt: number; expiresAt?: number | null };
type ViewerBlock = { id: string; principal?: string | null; operator: boolean; staffSubject?: string | null; revokedBy?: string | null; revokedAt: number };
type ViewerEvent = { id: string; action: string; actor?: string | null; operator: boolean; staffSubject?: string | null; reason?: string | null; requestId: string; at: number };
/** Database viewer (ADR 0010): never offered by SaaS-mode offerings. */
type Viewer = { enabled: boolean; operatorAccess: boolean; grants: ViewerGrant[]; blocks: ViewerBlock[] };

const API = "/v1/account/organizations";
const FIELD = /^[a-z][a-z0-9_]{0,62}$/;
const actions: Record<string, string> = { write: "Gesetzt", generate: "Erzeugt", reveal: "Angezeigt", regenerate: "Neu erzeugt" };
const DATABASE_VIEWER = "database-viewer";
const viewerActions: Record<string, string> = {
  grant_no_mfa: "Abgelehnt – aktuelle MFA fehlt", grant_not_approved: "Abgelehnt – Freigabe fehlt",
  grant_blocked: "Abgelehnt – gesperrt", ticket_expired: "Abgelehnt – Zugriff abgelaufen",
  grant_invalid_reason: "Abgelehnt – ungültiger Grund", grant_disabled: "Abgelehnt – Viewer deaktiviert",
  approve: "Betreiberzugriff erlaubt", withdraw: "Betreiberzugriff entzogen", grant: "Zugriff erteilt", revoke: "Zugriff widerrufen", unblock: "Sperre aufgehoben", open: "Geöffnet" };

class Problem extends Error {
  constructor(readonly response: Response) {
    super("instance request failed");
  }
}

function problem(status: number, back: string, conflict?: string): Response {
  const copy: Record<number, string> = {
    400: "Prüfe die Eingaben. Jeder Wert muss zum Feldtyp des Angebots passen.",
    403: "Dein Konto hat für diesen Vorgang an der Instanz keine Berechtigung.",
    404: "Die Instanz oder das Angebot wurde nicht gefunden.",
    409: conflict ?? "Die Änderung ist im aktuellen Zustand der Instanz nicht möglich.",
    412: "Die Instanz oder das Angebot wurde inzwischen geändert. Lade die Seite neu und prüfe die aktuellen Werte.",
  };
  const text = copy[status];
  if (!text) return fail(status, true);
  return page("Instanz", `<div class="account-page"><section><p>${e(text)}</p></section></div>`, status, { parent: { href: back, label: "Zurück" } });
}

function reveals(policy: string | undefined): boolean {
  return policy === "org_admin" || policy === "org_admin_once";
}

function input(field: SpecField, value: unknown, create: boolean): string {
  const name = `value.${field.id}`;
  const control = `field-${field.id}`;
  if (field.type === "bool" && !field.secret) {
    return `<label class="check"><input type="checkbox" id="${e(control)}" name="${e(name)}" value="true"${value === true ? " checked" : ""}> ${fieldLabel(field.id, field.label)}</label>`;
  }
  const hint = field.secret ? `<p class="notice" id="${e(control)}-hint">${create
    ? "Geheimer Wert. Er wird verschlüsselt gespeichert und hier nie wieder angezeigt."
    : "Geheimer Wert. Leer lassen, um den gespeicherten Wert zu behalten; eine Eingabe ersetzt ihn."}</p>` : "";
  const type = field.secret ? 'type="password" autocomplete="new-password"'
    : field.type === "int" ? 'type="number" step="1"'
    : field.type === "url" ? 'type="url"' : field.type === "email" ? 'type="email"'
    : field.type === "uuid" ? 'pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" spellcheck="false"' : "";
  const shown = !field.secret && (typeof value === "string" || typeof value === "number") ? String(value) : "";
  return `<label for="${e(control)}">${fieldLabel(field.id, field.label)}${field.secret ? " (geheim)" : ""}</label>${hint}<input id="${e(control)}" name="${e(name)}" ${type} maxlength="4096" value="${e(shown)}"${hint ? ` aria-describedby="${e(control)}-hint"` : ""}>`;
}

/** Map form controls to typed values; unchanged and empty entries are left out. */
export function submittedValues(fields: SpecField[], form: FormData, current: Record<string, unknown> = {}): Record<string, unknown> | undefined {
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = form.get(`value.${field.id}`);
    if (raw !== null && typeof raw !== "string") return;
    if (field.type === "bool" && !field.secret) {
      if (raw !== null && raw !== "true") return;
      if ((current[field.id] ?? false) !== (raw === "true")) values[field.id] = raw === "true";
      continue;
    }
    if (!raw) continue;
    if (raw.length > 4096) return;
    let value: unknown = field.secret ? raw : raw.trim();
    if (field.type === "int" && !field.secret) {
      if (!/^-?[0-9]{1,16}$/.test(raw.trim()) || !Number.isSafeInteger(Number(raw))) return;
      value = Number(raw);
    }
    if (field.secret || current[field.id] !== value) values[field.id] = value;
  }
  return values;
}

function eventRows(events: SecretEvent[], nameOf: (id: string) => string): string {
  if (!events.length) return "<p>Noch keine Ereignisse.</p>";
  return `<div class="table-scroll" tabindex="0"><table><thead><tr><th scope="col">Zeitpunkt</th><th scope="col">Feld</th><th scope="col">Aktion</th><th scope="col">Durch</th><th scope="col">Anfrage-ID</th></tr></thead><tbody>${
    events.map(event => `<tr><td>${singleLine(date(event.at))}</td><td>${nameOf(event.field)}</td><td>${e(actions[event.action] ?? event.action)}</td><td>${event.operator
      ? `Betreiber · Grund: ${e(event.reason ?? "")}` : event.actor ? `Konto <code>${e(event.actor)}</code>` : "System"}</td><td><code>${e(event.requestId)}</code></td></tr>`).join("")
  }</tbody></table></div>`;
}

function viewerSection(viewer: Viewer | undefined, events: Page<ViewerEvent> | undefined, path: string, manage: boolean, open: boolean, current: URLSearchParams): string {
  if (!viewer) return "";
  const who = (item: { operator: boolean; staffSubject?: string | null; reason?: string | null; actor?: string | null; principal?: string | null }) => item.operator
    ? `Betreiber <code>${e(item.staffSubject ?? "")}</code>${item.reason ? ` · Grund: ${e(item.reason)}` : ""}`
    : item.actor ?? item.principal ? `Konto <code>${e(item.actor ?? item.principal ?? "")}</code>` : "System";
  const grants = viewer.grants.length ? `<ul>${viewer.grants.map(grant => `<li>${who(grant)} · seit ${e(date(grant.createdAt))}${grant.expiresAt ? ` · bis ${e(date(grant.expiresAt))}` : ""}${manage
    ? confirmation("Widerrufen", "Dieser Datenbankzugriff wird widerrufen und gesperrt.", `<form method="post" action="${path}/viewer/grants/${e(grant.id)}/revoke" class="inline"><button type="submit" class="secondary">Widerrufen</button></form>`) : ""}</li>`).join("")}</ul>` : "<p>Keine offenen Zugriffe.</p>";
  const blocks = viewer.blocks.length ? `<h3>Gesperrt</h3><p class="notice">Von einem Owner oder Admin widerrufen. Ein neuer Zugriff ist erst nach dem Aufheben der Sperre möglich.</p><ul>${viewer.blocks.map(block => `<li>${who(block)} · seit ${e(date(block.revokedAt))}${manage
    ? ` <form method="post" action="${path}/viewer/blocks/${e(block.id)}/lift" class="inline"><button type="submit" class="secondary">Sperre aufheben</button></form>` : ""}</li>`).join("")}</ul>` : "";
  const items = events?.items ?? [];
  const trail = items.length ? `<div class="table-scroll" tabindex="0"><table><thead><tr><th scope="col">Zeitpunkt</th><th scope="col">Aktion</th><th scope="col">Durch</th><th scope="col">Anfrage-ID</th></tr></thead><tbody>${
    items.map(event => `<tr><td>${singleLine(date(event.at))}</td><td>${e(viewerActions[event.action] ?? event.action)}</td><td>${who(event)}</td><td><code>${e(event.requestId)}</code></td></tr>`).join("")}</tbody></table></div>` : "<p>Noch keine Ereignisse.</p>";
  const accessForm = `<form method="post" action="${path}/viewer/operator-access"><input type="hidden" name="allowed" value="${viewer.operatorAccess ? "false" : "true"}">
    <button type="submit" class="secondary">${viewer.operatorAccess ? "Betreiberzugriff entziehen" : "Betreiberzugriff erlauben"}</button></form>`;
  const access = !manage ? "" : viewer.operatorAccess
    ? confirmation("Betreiberzugriff entziehen", "Der Betreiber verliert den Zugriff auf diese Datenbank.", accessForm)
    : confirmation("Betreiberzugriff erlauben", "Betreiber können mit Begründung für höchstens acht Stunden zugreifen.", accessForm);
  return `<section><h2>Datenbank-Viewer</h2>
    <p class="notice">Öffnet sich auf der eigenen Adresse der Instanz mit einem einmaligen, 60 Sekunden gültigen Zugang. Eine Sitzung endet nach spätestens einer Stunde. Jeder Zugriff wird protokolliert.</p>
    ${viewer.enabled && open ? `<form method="post" action="${path}/viewer/open"><button type="submit">Datenbank öffnen</button></form>` : `<p class="notice">Der Viewer ist verfügbar, sobald die Instanz bereit ist.</p>`}
    <h3>Betreiberzugriff</h3><p>${viewer.operatorAccess ? "Erlaubt: Betreiber können mit Begründung für höchstens acht Stunden zugreifen." : "Nicht erlaubt: Betreiber haben keinen Zugriff auf diese Datenbank."}</p>${access}
    <h3>Offene Zugriffe</h3>${grants}${blocks}<h3>Viewer-Protokoll</h3>${trail}${more(path, events?.nextCursor, "viewerAfter", current)}</section>`;
}

function link(address: string): string {
  return `<a href="https://${e(address)}" rel="noopener noreferrer">${e(address)}</a>`;
}

function listView(org: Organization, instances: Page<Instance>, base: string, current: URLSearchParams): Response {
  const rows = instances.items.filter(item => id(item.id)).map(item => [
    `<a href="${base}/${item.id}">${singleLine(item.slug)}</a>`, singleLine(item.offeringName || item.offering), stateBadge(item.state),
    e(item.progress ?? "–"), item.state === "deleted" ? e(item.address) : link(item.address),
  ]);
  const table = rows.length ? resourceTable(["Kurzname", "Angebot", "Status", "Fortschritt", "Adresse"], rows, `Instanzen von ${org.name}`)
    : empty("Diese Organisation hat noch keine Instanzen.");
  return page("Instanzen", `<section>${table}${more(base, instances.nextCursor, "after", current)}</section>`, 200, {
    parent: { href: `/account/organizations/${org.id}`, label: org.name },
    action: { href: base + "/new", label: "Instanz erstellen" },
    refresh: instances.items.some(item => transitional(item.state)) ? 5 : undefined,
  });
}

function createView(org: Organization, base: string, offerings: Offering[], projects: { workspace: Workspace; projects: Project[] }[], chosen?: Offering): Response {
  const parent = { href: base, label: "Zu den Instanzen" };
  const picker = `<form method="get" action="${base}/new" class="actions offer-picker"><label>Angebot<select name="offering" required><option value="">Angebot auswählen</option>${
    offerings.map(item => `<option value="${e(item.slug)}"${item.slug === chosen?.slug ? " selected" : ""}>${e(item.spec.branding?.display_name || item.name)}</option>`).join("")
  }</select></label><button type="submit" class="secondary">Felder anzeigen</button></form>`;
  if (!offerings.length) {
    return page("Instanz erstellen", `<div class="account-page" data-drawer-content><section><p>Für diese Organisation sind keine Angebote freigegeben.</p></section></div>`, 200, { parent });
  }
  let form = "";
  if (chosen) {
    const options = projects.map(group => `<optgroup label="${e(group.workspace.name || `Workspace ${group.workspace.id}`)}">${
      group.projects.filter(project => id(project.id)).map(project => `<option value="${project.id}">${e(project.name || project.id)}</option>`).join("")}</optgroup>`).join("");
    const fields = chosen.spec.fields.filter(field => field.edit.includes("org_admin"));
    const generated = chosen.spec.generated ?? [];
    form = `<section><h2>${e(chosen.spec.branding?.display_name || chosen.name)} · Revision ${e(chosen.revision)}</h2>
      ${chosen.deleteGraceSeconds === undefined ? "" : `<p>Löschfrist: ${e(deletionGrace(chosen.deleteGraceSeconds))}</p>`}
      <form method="post" action="${base}/new"><input type="hidden" name="offering" value="${e(chosen.slug)}"><input type="hidden" name="revision" value="${e(chosen.revision)}">
      <label for="project">Projekt</label><select id="project" name="project" required><option value="">Projekt auswählen</option>${options}</select>
      <label for="slug">Kurzname</label><p class="notice" id="slug-hint">Bestimmt die Adresse der Instanz und kann später nicht geändert oder wiederverwendet werden.</p>
      <input id="slug" name="slug" required minlength="3" maxlength="40" pattern="[a-z][a-z0-9\\-]{1,38}[a-z0-9]" spellcheck="false" aria-describedby="slug-hint">
      ${fields.length ? `<h3>Einstellungen</h3>${fields.map(field => input(field, undefined, true)).join("")}` : ""}
      ${generated.length ? `<h3>Automatisch erzeugt</h3><ul>${generated.map(item => `<li>${fieldLabel(item.id, item.label)}</li>`).join("")}</ul>` : ""}
      <button type="submit">Instanz erstellen</button></form></section>`;
  }
  return page("Instanz erstellen", `<div class="account-page" data-drawer-content><section>${picker}</section>${form}</div>`, 200, { parent });
}

function detailView(org: Organization, instance: Detail, events: Page<SecretEvent>, base: string, current: URLSearchParams, viewer?: Viewer, viewerEvents?: Page<ViewerEvent>): Response {
  const path = `${base}/${instance.id}`;
  const manage = org.role === "owner" || org.role === "admin";
  const open = instance.state !== "deleting" && instance.state !== "deleted";
  const generation = `<input type="hidden" name="expectedGeneration" value="${e(instance.desiredGeneration)}">`;
  const status = `<section><h2>Status</h2><dl>
    <dt>Status</dt><dd>${stateBadge(instance.state)}</dd>
    <dt>Fortschritt</dt><dd>${e(instance.progress ?? "–")}</dd>
    <dt>Generation</dt><dd>${e(instance.observedGeneration)} von ${e(instance.desiredGeneration)} angewendet</dd>
    <dt>Adresse</dt><dd>${open ? link(instance.address) : e(instance.address)}</dd>
    <dt>Angebot</dt><dd>${e(instance.spec.branding?.display_name || instance.offeringName || instance.offering)} · Revision ${e(instance.revision)}</dd>
    <dt>Projekt</dt><dd><code>${e(instance.project)}</code></dd>
    <dt>Instanz-ID</dt><dd><code>${e(instance.id)}</code></dd>
    ${instance.state === "deleting" && instance.deleteAfter !== undefined ? `<dt>Löschung ab</dt><dd>${e(date(instance.deleteAfter))}</dd>` : ""}
    <dt>Erstellt</dt><dd>${e(date(instance.createdAt))}</dd></dl>
    ${transitional(instance.state) ? '<p class="notice" role="status" hidden data-refresh-status>Automatische Aktualisierung alle 5 Sekunden.</p>' : ""}</section>`;
  const editable = instance.spec.fields.filter(field => field.edit.includes("org_admin"));
  const settings = manage && open && editable.length ? `<section><h2>Einstellungen</h2><form data-drawer="Einstellungen bearbeiten" method="post" action="${path}/values">${generation}${
    editable.map(field => input(field, instance.values[field.id], false)).join("")}<button type="submit">Änderungen anwenden</button></form></section>` : "";
  const readonly = instance.spec.fields.filter(field => !field.secret && (!manage || !field.edit.includes("org_admin")));
  const values = readonly.length ? `<section><h2>Werte</h2><dl>${readonly.map(field => `<dt>${fieldLabel(field.id, field.label)}</dt><dd>${
    instance.values[field.id] === undefined ? "Nicht gesetzt" : e(String(instance.values[field.id]))}</dd>`).join("")}</dl></section>` : "";
  const declared = [
    ...instance.spec.fields.filter(field => field.secret).map(field => ({ id: field.id, label: field.label, reveal: field.reveal, generated: false })),
    ...(instance.spec.generated ?? []).map(item => ({ id: item.id, label: item.label, reveal: item.reveal, generated: true })),
  ];
  const secrets = declared.length ? `<section><h2>Geheimnisse</h2>${declared.map(item => {
    const stored = instance.secrets.find(secret => secret.field === item.id);
    const once = item.reveal === "org_admin_once";
    const canReveal = manage && open && stored && reveals(item.reveal) && !(once && stored.revealed);
    return `<div class="iam-row"><strong>${fieldLabel(item.id, item.label)}</strong> <span class="notice">${item.generated ? "Automatisch erzeugt" : "Eigener Wert"} · ${
      stored ? `gespeichert, Revision ${e(stored.revision)}${stored.revealed ? " · bereits angezeigt" : ""}` : "nicht gesetzt"}</span>${
      canReveal ? `<details><summary>Wert anzeigen</summary><p>${once ? "Der Wert wird genau einmal angezeigt. Danach kann er nur neu erzeugt werden." : "Die Anzeige wird im Protokoll festgehalten."}</p><form method="post" action="${path}/secrets/${e(item.id)}/reveal"><button type="submit">Jetzt anzeigen</button></form></details>` : ""}${
      manage && open && item.generated ? `<details data-confirm><summary>Neu erzeugen</summary><p>Der bisherige Wert wird ersetzt und die Instanz neu angewendet.</p><form method="post" action="${path}/secrets/${e(item.id)}/regenerate">${generation}<button type="submit" class="secondary">Neu erzeugen</button></form></details>` : ""}</div>`;
  }).join("")}</section>` : "";
  const audit = `<section><h2>Geheimnis-Protokoll</h2><p class="notice">Jedes Setzen, Erzeugen und Anzeigen, auch durch den Betreiber mit Begründung.</p>${eventRows(events.items, fieldLabels(instance.spec))}${more(path, events.nextCursor, "after", current)}</section>`;
  const others = (instance.spec.tools ?? []).filter(tool => tool.id !== DATABASE_VIEWER);
  const tools = viewerSection(viewer, viewerEvents, path, manage, open, current) + (others.length ? `<section><h2>Werkzeuge</h2><ul>${others.map(tool => `<li>${fieldLabel(tool.id)} <span class="notice">Noch nicht verfügbar</span></li>`).join("")}</ul></section>` : "");
  const grace = instance.deleteGraceSeconds === undefined ? "" : instance.deleteGraceSeconds === 0
    ? "Die Löschung beginnt sofort und kann nicht abgebrochen werden."
    : `Die Löschfrist beträgt ${e(deletionGrace(instance.deleteGraceSeconds))}. Bis zum Ablauf kannst du die Löschung abbrechen.`;
  const cancel = manage && instance.state === "deleting"
    && instance.deleteAfter !== undefined && instance.deleteAfter * 1000 > Date.now() ? `<section><h2>Löschung abbrechen</h2><p>Bis zum Ende der Löschfrist kann die Löschung abgebrochen werden. Die Instanz wird danach wieder angewendet.</p><form method="post" action="${path}/cancel-delete"><button type="submit" class="secondary">Löschung abbrechen</button></form></section>` : "";
  const remove = manage && open ? `<section><h2>Instanz löschen</h2><details data-confirm><summary>Instanz löschen</summary><p class="sz-dialog-warning">${grace} Bei der Löschung werden alle Daten und Geheimnisse der Instanz entfernt. Das Protokoll bleibt erhalten. Der Kurzname bleibt reserviert.</p><form method="post" action="${path}/delete">
    <label for="confirm">Zur Bestätigung <code>${e(instance.slug)}</code> eingeben</label><input id="confirm" name="confirm" required autocomplete="off" spellcheck="false" pattern="${e(instance.slug)}">
    <button type="submit">Endgültig löschen</button></form></details></section>` : "";
  return page(instance.slug, `<div class="account-page wide-page">${status}${settings}${values}${secrets}${audit}${tools}${cancel}${remove}</div>`,
    200, { parent: { href: base, label: "Zu den Instanzen" }, refresh: transitional(instance.state) ? 5 : undefined });
}

function revealedView(path: string, field: string, value: string): Response {
  return page("Geheimnis anzeigen", `<div class="account-page"><section class="warning" role="alert"><p><strong>Kopiere den Wert jetzt.</strong> Er wird nicht erneut angezeigt, wenn das Angebot eine einmalige Anzeige vorsieht. Gib ihn nur über einen sicheren Weg weiter.</p>
    <label for="secret">${fieldLabel(field)}</label><input id="secret" value="${e(value)}" readonly autocomplete="off" spellcheck="false">
    <button type="button" data-copy="secret">Kopieren</button></section></div>`, 200, { copy: true, parent: { href: path, label: "Zur Instanz" } });
}

/** `/account/organizations/{org}/instances[/…]`; `rest` is the path after `instances`. */
export async function instancesPage(core: Core, expired: () => Response, org: string, rest: string[], url: URL, form?: FormData): Promise<Response> {
  const base = `/account/organizations/${org}/instances`;
  const api = `${API}/${org}/instances`;
  const back = rest[0] && id(rest[0]) ? `${base}/${rest[0]}` : base;
  async function call(path: string, method = "GET", data?: object, conflict?: string): Promise<Response> {
    const response = await core(path, method, data);
    if (response.status === 401) throw new Problem(expired());
    if (!response.ok) throw new Problem(problem(response.status, back, conflict));
    return response;
  }
  const read = async <T>(path: string): Promise<T> => await (await call(path)).json() as T;
  const text = (name: string, max: number): string => {
    const value = form?.get(name);
    if (typeof value !== "string" || !value || value.length > max) throw new Problem(problem(400, back));
    return value;
  };
  const generation = (): number => {
    const raw = text("expectedGeneration", 19);
    if (!/^[1-9][0-9]{0,15}$/.test(raw)) throw new Problem(problem(400, back));
    return Number(raw);
  };
  try {
    const organization = await read<Organization>(`${API}/${org}`);
    if (!form) {
      if (!rest.length) {
        const after = url.searchParams.get("after");
        if (after !== null && !id(after)) return problem(400, base);
        return listView(organization, await read<Page<Instance>>(api + (after ? `?after=${after}` : "")), base, url.searchParams);
      }
      if (rest.length === 1 && rest[0] === "new") {
        const catalog = (await read<{ offerings: Offering[] }>(`${API}/${org}/offerings`)).offerings;
        const chosen = catalog.find(item => item.slug === url.searchParams.get("offering"));
        // ponytail: first page of workspaces and projects; page when organizations hold more than 50.
        const workspaces = chosen ? (await read<Page<Workspace>>(`${API}/${org}/workspaces`)).items.filter(item => id(item.id)) : [];
        const projects = await Promise.all(workspaces.map(async workspace => ({
          workspace, projects: (await read<Page<Project>>(`/v1/account/workspaces/${workspace.id}/projects`)).items,
        })));
        return createView(organization, base, catalog, projects, chosen);
      }
      if (rest.length === 1 && id(rest[0])) {
        const after = url.searchParams.get("after"), viewerAfter = url.searchParams.get("viewerAfter");
        if ((after !== null && !id(after)) || (viewerAfter !== null && !id(viewerAfter))) return problem(400, back);
        const [detail, events] = await Promise.all([
          read<Detail>(`${api}/${rest[0]}`),
          read<Page<SecretEvent>>(`${api}/${rest[0]}/secret-events` + (after ? `?after=${after}` : "")),
        ]);
        const offersViewer = detail.spec.tools?.some(tool => tool.id === DATABASE_VIEWER);
        const [viewer, viewerEvents] = offersViewer ? await Promise.all([
          read<Viewer>(`${api}/${rest[0]}/viewer`),
          read<Page<ViewerEvent>>(`${api}/${rest[0]}/viewer/events` + (viewerAfter ? `?after=${viewerAfter}` : "")),
        ]) : [undefined, undefined];
        return detailView(organization, detail, events, base, url.searchParams, viewer, viewerEvents);
      }
      return fail(404, true);
    }
    if (rest.length === 1 && rest[0] === "new") {
      const slug = text("offering", 48);
      const offering = (await read<{ offerings: Offering[] }>(`${API}/${org}/offerings`)).offerings.find(item => item.slug === slug);
      if (!offering) return problem(404, base);
      const project = text("project", 19);
      if (!id(project)) return problem(400, base);
      const values = submittedValues(offering.spec.fields.filter(field => field.edit.includes("org_admin")), form);
      if (!values) return problem(400, base);
      const revision = text("revision", 9);
      if (!/^[1-9][0-9]{0,8}$/.test(revision)) return problem(400, base);
      const created = await (await call(api, "POST", { project, offering: slug, slug: text("slug", 40), revision: Number(revision), values },
        "Der Kurzname ist bereits vergeben oder reserviert.")).json() as Receipt;
      return id(created.id) ? go(`${base}/${created.id}`) : fail(503, true);
    }
    const instance = rest[0];
    if (!id(instance)) return fail(404, true);
    const path = `${api}/${instance}`;
    if (rest.length === 2 && rest[1] === "values") {
      const detail = await read<Detail>(path);
      const values = submittedValues(detail.spec.fields.filter(field => field.edit.includes("org_admin")), form, detail.values);
      if (!values) return problem(400, back);
      if (!Object.keys(values).length) return go(back);
      await call(path + "/values", "PATCH", { expectedGeneration: generation(), values }, "Die Instanz wird gerade gelöscht.");
      return go(back);
    }
    if (rest.length === 2 && rest[1] === "cancel-delete") {
      await call(path + "/cancel-delete", "POST", undefined, "Die Löschfrist ist abgelaufen oder die Instanz wird nicht gelöscht.");
      return go(back);
    }
    if (rest.length === 2 && rest[1] === "delete") {
      await call(path, "DELETE", { confirm: text("confirm", 40) }, "Die Instanz wird bereits gelöscht.");
      return go(back);
    }
    if (rest.length === 3 && rest[1] === "viewer" && rest[2] === "open") {
      // Top-level navigation to the view origin; never a frame on the Console origin.
      const ticket = await (await call(`${path}/viewer/ticket`, "POST", {}, "Die Instanz bietet gerade keinen Datenbank-Viewer.")).json() as { url?: unknown };
      return typeof ticket.url === "string" && ticket.url.startsWith("https://") ? go(ticket.url) : fail(503, true);
    }
    if (rest.length === 3 && rest[1] === "viewer" && rest[2] === "operator-access") {
      const allowed = text("allowed", 5);
      if (allowed !== "true" && allowed !== "false") return problem(400, back);
      await call(`${path}/viewer/operator-access`, "PUT", { allowed: allowed === "true" }, "Die Instanz bietet keinen Datenbank-Viewer.");
      return go(back);
    }
    if (rest.length === 5 && rest[1] === "viewer" && rest[2] === "grants" && id(rest[3] ?? "") && rest[4] === "revoke") {
      await call(`${path}/viewer/grants/${rest[3]}`, "DELETE");
      return go(back);
    }
    if (rest.length === 5 && rest[1] === "viewer" && rest[2] === "blocks" && id(rest[3] ?? "") && rest[4] === "lift") {
      await call(`${path}/viewer/blocks/${rest[3]}`, "DELETE");
      return go(back);
    }
    const field = rest[2];
    if (rest.length === 4 && rest[1] === "secrets" && field && FIELD.test(field)) {
      if (rest[3] === "regenerate") {
        await call(`${path}/secrets/${field}/regenerate`, "POST", { expectedGeneration: generation() }, "Die Instanz wird gerade gelöscht.");
        return go(back);
      }
      if (rest[3] === "reveal") {
        const revealed = await (await call(`${path}/secrets/${field}/reveal`, "POST", undefined,
          "Dieser Wert wurde bereits einmal angezeigt. Erzeuge ihn neu, um einen neuen Wert zu erhalten.")).json() as { value?: unknown };
        return typeof revealed.value === "string" ? revealedView(back, field, revealed.value) : fail(503, true);
      }
    }
    return fail(404, true);
  } catch (error) {
    if (error instanceof Problem) return error.response;
    throw error;
  }
}
