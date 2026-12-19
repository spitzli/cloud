import { preferenceCookies } from "../console/preferences.js";
import { settingsPage } from "../console/settings.js";
import {
  authorizationCode, clearCookie, cookieValue, COOKIE_VALUE_LIMIT, loadConfig, operatorBasePath, now, openCookie, openValue, random, sameSecret,
  sealCookie, sealValue, setCookie, type ConsoleConfig, type Fetch,
} from "../console/auth.js";
import { copyScript, escaping as e, help, helpHeading, helpLabel, page, withShell } from "../console/view.js";
import { editorBundle } from "./editor-bundle.js" with { type: "macro" };
import { isOfferingsPath, offeringsPanel, type StepUpState } from "./offerings.js";
import { saasPanel } from "./saas.js";
import { customersPanel } from "./customers.js";
import { privateReferenceHeaders, referenceAsset, referencePage } from "../api-reference.js";
import operatorReference from "./openapi.json";
import { identitySettings } from "./identity.js";
import { updateControllerClient, type OperatorUpdates } from "./update-controller.js";
import type { UpdateSnapshot } from "./updates.js";

function operatorCookies(config: ConsoleConfig) {
  // __Host- requires Path=/; keep narrower cookies host-only by omitting Domain.
  const prefix = config.basePath ? "__Secure-spitzli-operator" : "__Host-spitzli-operator";
  return {
    path: config.basePath || "/",
    login: `${prefix}-login`,
    session: `${prefix}-session`,
    stepUp: `${prefix}-step-up`,
  };
}

const STEP_UP_SECONDS = 600;
/** ID tokens can exceed one cookie; two parts hold about 5.6 KB and keep the request headers well below 16 KB. */
const STEP_UP_PARTS = 2;
const NEXT = /^\/instances\/[1-9][0-9]{0,18}$/;

type Login = { state: string; verifier: string; docs?: boolean; next?: string; expires: number };
type StepUp = StepUpState & { expires: number };
type Session = { accessToken: string; csrf: string; expires: number };
type Configuration = { revision: number; settings: Record<string, unknown> };
type Plugin = { revision: number; etag: string; title: string; fields: Field[]; configuration: Record<string, unknown> };
type Field = { name: string; kind: "string" | "boolean" | "integer" | "number" | "enum" | "other"; options?: string[] };

const INSTANCE = /^\/plugins\/([a-z0-9][a-z0-9_-]{0,63})$/;
const SCOPED_PLUGIN = /^\/plugins\/([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*\.v[1-9][0-9]*)\/([a-z0-9][a-z0-9_-]{0,63})$/;

type PluginTarget = { namespace?: string; instance: string };

function pluginTarget(path: string): PluginTarget | undefined {
  const match = SCOPED_PLUGIN.exec(path);
  if (match?.[1] && match[1].length <= 100 && match[2]) return { namespace: match[1], instance: match[2] };
  const instance = INSTANCE.exec(path)?.[1];
  if (instance) return { instance };
}

function pluginPath({ namespace, instance }: PluginTarget) {
  return namespace ? `/plugins/${namespace}/${instance}` : `/plugins/${instance}`;
}

function pluginList(value: unknown): Response {
  const items = record(value).items;
  if (!Array.isArray(items)) return statusPage(503);
  const links = items.map(record).flatMap(({ namespace, instance, title, version }) => {
    if (typeof namespace !== "string" || typeof instance !== "string" ||
        typeof title !== "string" || typeof version !== "string") return [];
    const path = pluginPath({ namespace, instance });
    return pluginTarget(path)?.namespace === namespace
      ? [`<li><a href="${e(path)}">${e(title)}</a> · ${e(instance)} · ${e(version)}</li>`]
      : [];
  });
  return page("Plugins", `<section>${helpHeading("Freigegebene Plugins", "Öffne eine Provider-Instanz, um die Einstellungen der angezeigten Plugin-Version zu bearbeiten.")}${
    links.length ? `<ul>${links.join("")}</ul>` : "<p>Es sind keine Plugin-Einstellungen freigegeben.</p>"
  }</section>`, 200, { parent: { href: "/setup", label: "Zur Installation" } });
}


function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

/**
 * The step-up state of a login, sealed once and split over STEP_UP_PARTS cookies.
 * Without a storable ID token it records why, so the panel explains instead of
 * sending staff into another login that cannot help.
 */
export function stepUpCookies(config: ConsoleConfig, idToken: string | undefined): string[] {
  const cookies = operatorCookies(config);
  const issued = now(), expires = issued + STEP_UP_SECONDS;
  let value = sealValue(config, cookies.stepUp, idToken ? { idToken, issued } : { issued, problem: "missing" }, expires);
  if (value.length > COOKIE_VALUE_LIMIT * STEP_UP_PARTS) value = sealValue(config, cookies.stepUp, { issued, problem: "oversized" }, expires);
  return Array.from({ length: STEP_UP_PARTS }, (_, index) => {
    const part = value.slice(index * COOKIE_VALUE_LIMIT, (index + 1) * COOKIE_VALUE_LIMIT);
    return part ? setCookie(`${cookies.stepUp}-${index}`, part, expires, cookies.path) : clearCookie(`${cookies.stepUp}-${index}`, cookies.path);
  });
}

export function openStepUp(config: ConsoleConfig, request: Request): StepUpState | undefined {
  const cookies = operatorCookies(config);
  const parts: string[] = [];
  for (let index = 0; index < STEP_UP_PARTS; index++) {
    const part = cookieValue(request, `${cookies.stepUp}-${index}`);
    if (part === undefined) break;
    parts.push(part);
  }
  return parts.length ? openValue<StepUp>(config, cookies.stepUp, parts.join(""), COOKIE_VALUE_LIMIT * STEP_UP_PARTS) : undefined;
}

function redirect(location: string, ...cookies: string[]): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

function statusPage(status: number): Response {
  const text = status === 401 || status === 403 ? "Dieses Konto hat keinen Zugriff auf die Installation."
    : status === 412 ? "Die Konfiguration wurde bereits geändert. Öffne den Wizard erneut und prüfe die aktuelle Revision."
    : status === 409 ? "Die Änderung betrifft einen bestehenden Dateibereich."
    : status === 400 ? "Prüfe die Eingaben und öffne den Wizard erneut."
    : status === 404 ? "Für diese Provider-Instanz gibt es keine freigegebenen Plugin-Einstellungen."
    : "Die Konfigurations-API ist gerade nicht verfügbar.";
  return page("Installation konfigurieren", `<section><p>${text}</p></section>`, status, { parent: { href: "/setup", label: "Zum Wizard" } });
}

// ponytail: renders the scalar fields of the approved Protobuf-derived schema; nested messages,
// lists and maps stay API-only and are preserved on save.
function fieldsOf(schema: Record<string, unknown>, message: string): Field[] {
  const root = record(record(schema.$defs)[message]);
  return Object.entries(record(root.properties)).map(([name, raw]) => {
    const value = record(raw);
    const variants = Array.isArray(value.anyOf) ? value.anyOf.map(record) : [];
    const options = variants.find(variant => Array.isArray(variant.enum) && variants.some(other => other.type === "integer"))?.enum;
    if (Array.isArray(options)) return { name, kind: "enum", options: options.filter((item): item is string => typeof item === "string") };
    if (variants.some(variant => variant.type === "number")) return { name, kind: "number" };
    if (value.type === "string" || value.type === "boolean" || value.type === "integer") return { name, kind: value.type };
    return { name, kind: "other" };
  });
}

function pluginOf(data: Record<string, unknown>, etag: string | null, target: PluginTarget): Plugin | undefined {
  const revision = data.revision;
  const contract = record(data.contract);
  const configuration = record(contract.configuration);
  const slot = Array.isArray(contract.ui) ? contract.ui.map(record).find(item => item.slot === "installation_settings") : undefined;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error("invalid plugin configuration revision");
  }
  const digest = contract.manifestSha256;
  if (target.namespace && (contract.namespace !== target.namespace || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))) {
    throw new Error("invalid plugin configuration release");
  }
  const expected = target.namespace ? `"${String(digest)}:${target.instance}:${revision}"` : `"${revision}"`;
  if (etag !== expected) throw new Error("invalid plugin configuration revision");
  if (!slot || typeof slot.title !== "string" || typeof configuration.message !== "string") return;
  return { revision, etag, title: slot.title, fields: fieldsOf(record(configuration.schema), configuration.message), configuration: record(data.configuration) };
}

function input(field: Field, value: unknown): string {
  const id = `field-${e(field.name)}`;
  const label = helpLabel("field-" + field.name, field.name, {
    boolean: "Setze das Häkchen, um diese Option für die Provider-Instanz zu aktivieren.",
    enum: "Wähle einen vom Plugin vorgegebenen Wert. Mit „Standard“ entfernst du die eigene Auswahl.",
    integer: "Gib eine ganze Zahl ein. Ein leeres Feld entfernt den eigenen Wert.",
    number: "Gib eine Zahl mit Punkt als Dezimalzeichen ein. Ein leeres Feld entfernt den eigenen Wert.",
    string: "Trage den Text für diese Plugin-Einstellung ein. Ein leeres Feld entfernt den eigenen Wert.",
    other: "Diese strukturierte Einstellung bleibt beim Speichern unverändert. Du kannst sie über die Operator-API bearbeiten.",
  }[field.kind]);
  const name = `name="field.${e(field.name)}" id="${id}"`;
  switch (field.kind) {
    case "boolean":
      return `${label}<input type="checkbox" ${name} value="true"${value === true ? " checked" : ""}>`;
    case "enum":
      return `${label}<select ${name}><option value="">Standard</option>${(field.options ?? []).map(option =>
        `<option value="${e(option)}"${option === value ? " selected" : ""}>${e(option)}</option>`).join("")}</select>`;
    case "other":
      return `${label}<p class="notice" id="${id}">Nur über die Operator-API bearbeitbar: <code>${e(JSON.stringify(value ?? null))}</code></p>`;
    default: {
      const type = field.kind === "integer" ? ' type="number" step="1"' : field.kind === "number" ? ' inputmode="decimal"' : "";
      const shown = typeof value === "string" || typeof value === "number" ? String(value) : "";
      return `${label}<input${type} ${name} value="${e(shown)}" maxlength="1024">`;
    }
  }
}

function pluginView(target: PluginTarget, plugin: Plugin, session: Session): Response {
  const { instance } = target;
  return page(plugin.title, `
    <section>${helpHeading("Plugin-Einstellungen", "Deine Änderungen gelten für diese Provider-Instanz. Zugangsdaten verwaltest du getrennt in der Deployment-Konfiguration.")}<dl><dt>Provider-Instanz ${help("Provider-Instanz", "Der Name zeigt dir, für welche Instanz des Plugins du die Einstellungen änderst.")}</dt><dd><code>${e(instance)}</code></dd><dt>Revision ${help("Revision", "Diese Nummer kennzeichnet den gespeicherten Stand der Plugin-Einstellungen und schützt vor dem Überschreiben neuerer Änderungen.")}</dt><dd>${plugin.revision}</dd></dl>
    <form data-drawer="Plugin bearbeiten" method="post" action="${e(pluginPath(target))}"><input type="hidden" name="csrf" value="${e(session.csrf)}"><input type="hidden" name="revision" value="${plugin.revision}">${target.namespace ? `<input type="hidden" name="etag" value="${e(plugin.etag)}">` : ""}
      ${plugin.fields.map(field => input(field, plugin.configuration[field.name])).join("")}
      <p class="notice">Nur nicht geheime Einstellungen. Zugangsdaten bleiben in der Deployment-Konfiguration.</p>
      <button type="submit">Einstellungen speichern</button>
    </form></section>`, 200, { parent: { href: "/plugins", label: "Zu den Plugins" } });
}

// Core validates the result against the pinned descriptor; this only maps form controls to Protobuf JSON.
function submitted(plugin: Plugin, form: FormData): Record<string, unknown> | undefined {
  const next = { ...plugin.configuration };
  for (const field of plugin.fields) {
    if (field.kind === "other") continue;
    const raw = form.get(`field.${field.name}`);
    if (raw !== null && typeof raw !== "string") return;
    delete next[field.name];
    if (field.kind === "boolean") {
      if (raw === "true") next[field.name] = true;
      else if (raw !== null) return;
      continue;
    }
    if (!raw) continue;
    if (raw.length > 1024) return;
    if (field.kind === "integer") {
      if (!/^-?[0-9]{1,10}$/.test(raw)) return;
      next[field.name] = Number(raw);
    } else if (field.kind === "number") {
      const value = Number(raw);
      if (!Number.isFinite(value)) return;
      next[field.name] = value;
    } else if (field.kind === "enum") {
      if (!field.options?.includes(raw)) return;
      next[field.name] = raw;
    } else next[field.name] = raw;
  }
  return next;
}

function wizard(current: Configuration, session: Session, saas: string, plugin?: string, status = 200): Response {
  const storage = record(current.settings.file_storage);
  const instances = Object.keys(record(storage.backends));
  const policies = Object.entries(record(storage.placement));
  const fields = `<input type="hidden" name="csrf" value="${e(session.csrf)}"><input type="hidden" name="revision" value="${current.revision}">`;
  const fieldValue = (value: unknown, fallback = ""): string =>
    typeof value === "string" || typeof value === "number" ? String(value) : fallback;
  const smtp = record(current.settings.smtp);
  const lanes = current.settings.worker_concurrency;
  const saved = typeof lanes === "number" && Number.isInteger(lanes) && lanes >= 1 && lanes <= 8 ? lanes : 1;
  const purposes = policies.length === 0
    ? '<p>Es sind noch keine Speicherzwecke eingerichtet.</p>'
    : `<ul>${policies.map(([purpose, data]) => {
      const rule = record(data);
      return `<li>${e(purpose)} – ${e(typeof rule.default === "string" ? rule.default : "Nur Workspace-Regeln")}</li>`;
    }).join("")}</ul>
    <form data-drawer="Speicherzuordnung bearbeiten" method="post" action="/setup">${fields}
      ${helpLabel("purpose", "Speicherzweck", "Wähle die Art von Daten aus, für die du den Standardspeicher ändern möchtest.")}<select required name="purpose" id="purpose">${policies.map(([name]) => `<option value="${e(name)}">${e(name)}</option>`).join("")}</select>
      ${helpLabel("backend", "Neues Standard-Backend", "Wähle den eingerichteten Speicher, der für diesen Zweck gilt, wenn der Arbeitsbereich keine eigene Regel hat.")}<select required name="backend" id="backend"><option value="">Bitte auswählen</option>${instances.map(name => `<option value="${e(name)}">${e(name)}</option>`).join("")}</select>
      <button name="action" value="placement">Speicherregel speichern</button>
    </form>`;
  return page("Installation einrichten", `
    <section>${helpHeading("Installation", "Hier siehst du, ob die Datenbank erreichbar ist und welchen Stand die gespeicherten Einstellungen haben.")}<dl><dt>Datenbank ${help("Datenbank", "Die Konfiguration liegt in der Datenbank. „Verbunden“ bedeutet, dass die Installation sie abrufen konnte.")}</dt><dd>Verbunden</dd><dt>Konfigurationsrevision ${help("Konfigurationsrevision", "Die Nummer steigt bei jedem Speichern. Sie verhindert, dass du mit einem älteren Formular neuere Änderungen überschreibst.")}</dt><dd>${current.revision}</dd>
      ${plugin ? `<dt>Plugin-Einstellungen ${help("Plugin-Einstellungen", "Über diesen Link öffnest du die Einstellungen der Standardinstanz des Plugins.")}</dt><dd><a href="/plugins/default">${e(plugin)}</a></dd>` : ""}</dl></section>
    ${saas}
    <section>${helpHeading("Provisionierungs-Worker", "Dieser Hintergrunddienst arbeitet Aufträge aus der Warteschlange ab, etwa zum Bereitstellen oder Löschen von Apps.")}<form data-drawer="Worker bearbeiten" method="post" action="/setup">${fields}
      ${helpLabel("worker-concurrency", "Gleichzeitige Aufträge", "Wähle, wie viele Aufträge zum Bereitstellen oder Löschen der Worker parallel bearbeitet (1 bis 8). Die Änderung gilt nach dem Worker-Neustart.")}<input id="worker-concurrency" name="lanes" type="number" min="1" max="8" value="${saved}" required>
      <p class="notice">Der Worker übernimmt die Einstellung beim Neustart.</p>
      <button name="action" value="workers">Worker-Einstellung speichern</button>
    </form></section>
    <section>${helpHeading("E-Mail-Versand", "Hier legst du fest, über welchen SMTP-Server und mit welchem Absender die Installation E-Mails verschickt.")}<form data-drawer="E-Mail-Versand bearbeiten" method="post" action="/setup">${fields}
      ${helpLabel("smtp-host", "SMTP-Host", "Gib den Hostnamen des freigegebenen Mailservers ohne Protokoll und Port ein.")}<input id="smtp-host" name="host" value="${e(fieldValue(smtp.host))}" required maxlength="253">
      ${helpLabel("smtp-port", "Port", "Trage die Portnummer ein, die dein Mailserver für die gewählte Verschlüsselung vorgibt.")}<input id="smtp-port" name="port" type="number" min="1" max="65535" value="${e(fieldValue(smtp.port, '587'))}" required>
      ${helpLabel("smtp-tls", "Verschlüsselung", "Bei STARTTLS wechselt die Verbindung nach dem ersten Kontakt zu TLS. Bei implizitem TLS ist sie von Anfang an verschlüsselt.")}<select id="smtp-tls" name="tls"><option value="starttls">STARTTLS</option><option value="implicit" ${smtp.tls === 'implicit' ? 'selected' : ''}>Implizites TLS</option></select>
      ${helpLabel("smtp-from", "Absenderadresse", "Diese E-Mail-Adresse sehen Empfänger im Absenderfeld.")}<input id="smtp-from" name="sender_address" type="email" value="${e(fieldValue(smtp.sender_address))}" required>
      ${helpLabel("smtp-name", "Absendername", "Dieser Name erscheint neben der Absenderadresse im Posteingang.")}<input id="smtp-name" name="sender_name" value="${e(fieldValue(smtp.sender_name))}" required maxlength="100">
      ${helpLabel("smtp-ref", "Secret-Referenz", "Gib den freigegebenen Namen der hinterlegten SMTP-Zugangsdaten ein. Lass das Feld bei Versand ohne Anmeldung leer und trage hier nie ein Passwort ein.")}<input id="smtp-ref" name="credential_ref" value="${e(fieldValue(smtp.credential_ref))}" maxlength="64">
      <button name="action" value="smtp">SMTP-Profil speichern</button>
    </form></section>
    <section>${helpHeading("Speicherzuordnung", "Hier ordnest du jedem Speicherzweck einen Standardspeicher zu. Eigene Regeln für einzelne Arbeitsbereiche bleiben erhalten.")}${purposes}</section>
  `, status, { logout: { csrf: session.csrf } });
}

function updateView(snapshot: UpdateSnapshot, session: Session) {
  const versions = snapshot.components.map(component => `<dt>${e(component.title)}</dt><dd>${e(component.version)}</dd>`).join("");
  const cards = snapshot.candidates.map(candidate => `<section>
    ${helpHeading("Verfügbares Update", "Vergleiche die Versionen deiner Installation mit dem freigegebenen Update. Der Rollout umfasst das gesamte Paket.")}
    <ul>${candidate.changes.map(change => `<li>${e(change.title)} · ${e(change.installed ?? 'Neu')} → ${e(change.available)}</li>`).join("")}</ul>
    <p>Freigegebener Deployment-Commit <code>${e(candidate.revision)}</code></p>
    <form data-drawer="Update prüfen" method="post" action="/updates">
      <input type="hidden" name="csrf" value="${e(session.csrf)}">
      <input type="hidden" name="current" value="${e(snapshot.installed ?? '')}">
      <input type="hidden" name="target" value="${e(candidate.revision)}">
      <input type="hidden" name="approval" value="${e(candidate.approval)}">
      <div class="help-label"><label class="identity-check"><input type="checkbox" name="confirm" value="${e(candidate.revision)}" required> Rollout bestätigen</label>${help("Rollout bestätigen", "Mit „Update starten“ veranlasst du den Wechsel auf den angezeigten Commit. Dabei können Dienste neu starten.")}</div>
      <button type="submit">Update starten</button>
    </form></section>`).join("");
  const state = snapshot.phase === "rolling" ? "Fleet hat den Rollout noch nicht bestätigt."
    : snapshot.phase === "blocked" ? "Fleet oder der Release-Katalog meldet einen Stand, der geprüft werden muss."
    : snapshot.candidates.length ? "Ein freigegebener Rollout ist verfügbar." : "Für diese Installation gibt es kein freigegebenes Update.";
  return page("Updates", `<nav><a href="/updates">Status prüfen</a></nav>
    <section>${helpHeading("Installierte Versionen", "Hier siehst du die Komponentenversionen des zuletzt von Fleet bestätigten Stands.")}<p>${e(state)}</p>${snapshot.installed ? `<p>Von Fleet bestätigter Commit <code>${e(snapshot.installed)}</code></p>` : ''}${versions ? `<dl>${versions}</dl>` : ''}</section>${cards}`, 200, { parent: { href: "/setup", label: "Zur Installation" } });
}

export function createOperator(config: ConsoleConfig, fetcher: Fetch = fetch, updates?: OperatorUpdates) {
  const basePath = operatorBasePath(config.basePath);
  const cookies = operatorCookies(config);
  const flow = authorizationCode(config, fetcher, `${config.origin}${basePath}/api/auth/callback`);
  const configurationUrl = `${config.coreOrigin}/v1/operator/config`;

  function configuration(session: Pick<Session, "accessToken">, settings?: object, revision?: number) {
    return fetcher(configurationUrl, {
      method: settings ? "PUT" : "GET",
      redirect: "error", signal: AbortSignal.timeout(6000),
      headers: {
        authorization: `Bearer ${session.accessToken}`, accept: "application/json",
        ...(settings ? { "content-type": "application/json", "if-match": `"${revision}"` } : {}),
      },
      ...(settings ? { body: JSON.stringify(settings) } : {}),
    });
  }

  function pluginConfiguration(session: Pick<Session, "accessToken">, target: PluginTarget, value?: object, etag?: string) {
    const path = target.namespace ? pluginPath(target) : `/plugin/${target.instance}`;
    return fetcher(`${config.coreOrigin}/v1/operator${path}`, {
      method: value ? "PUT" : "GET",
      redirect: "error", signal: AbortSignal.timeout(6000),
      headers: {
        authorization: `Bearer ${session.accessToken}`, accept: "application/json",
        ...(value && etag ? { "content-type": "application/json", "if-match": etag } : {}),
      },
      ...(value ? { body: JSON.stringify(value) } : {}),
    });
  }

  async function plugin(session: Session, target: PluginTarget): Promise<Plugin | number> {
    const response = await pluginConfiguration(session, target);
    if (!response.ok) return response.status;
    return pluginOf(record(await response.json()), response.headers.get("etag"), target) ?? 404;
  }

  async function snapshot(response: Response): Promise<Configuration> {
    const data = record(await response.json());
    const revision = data.revision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 ||
      response.headers.get("etag") !== `"${revision}"`) {
      throw new Error("invalid operator configuration revision");
    }
    return { revision, settings: record(data.settings) };
  }

  async function setup(session: Session, error?: number) {
    const response = await configuration(session);
    if (!response.ok) return statusPage(response.status);
    const current = await snapshot(response);
    const [settings, saas] = await Promise.all([
      plugin(session, { instance: "default" }).catch(() => undefined),
      saasPanel(config.coreOrigin, fetcher, session).render(error),
    ]);
    return wizard(current, session, saas, typeof settings === "object" ? settings.title : undefined, error);
  }

  const handle = withShell({ branding: config.branding, operator: true, accounts: false, updates: !!updates }, async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      const session = openCookie<Session>(config, request, cookies.session);
      if (path === "/identity") {
        if (!session) return redirect("/");
        return await identitySettings(config, fetcher, request, session, sameSecret);
      }
      if (path === "/customers" || path.startsWith("/customers/")) {
        if (!session) return redirect("/");
        return await customersPanel(config, fetcher, request, session, sameSecret);
      }
      if (isOfferingsPath(path)) {
        if (!session) return redirect("/");
        return await offeringsPanel(config, fetcher, request, session, sameSecret, openStepUp(config, request));
      }
      if (request.method === "GET") {
        const asset = referenceAsset(path, basePath);
        if (asset) return asset;
        if (path === "/docs" || path === "/docs/openapi.json") {
          const spec = path === "/docs/openapi.json";
          const verified = session ? await fetcher(configurationUrl, {
            method: "HEAD", redirect: "error", signal: AbortSignal.timeout(6000),
            headers: { authorization: `Bearer ${session.accessToken}` },
          }) : undefined;
          if (!verified?.ok) {
            const status = verified?.status ?? 401;
            if (spec) return new Response(null, { status, headers: privateReferenceHeaders });
            if (status === 401) return redirect("/login?next=docs", clearCookie(cookies.session, cookies.path));
            const response = statusPage(status);
            for (const [key, value] of Object.entries(privateReferenceHeaders)) response.headers.set(key, value);
            return response;
          }
          return spec
            ? Response.json(operatorReference, { headers: { ...privateReferenceHeaders, "X-Content-Type-Options": "nosniff" } })
            : referencePage(`${config.branding?.productName ?? "Spitzli Cloud"} Operator API`, config.branding, basePath);
        }
        if (path === "/editor.js") return new Response(editorBundle(), { headers: {
          "Content-Type": "text/javascript; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=3600",
        } });
        if (path === "/copy.js") return new Response(copyScript, { headers: { "content-type": "text/javascript; charset=utf-8", "x-content-type-options": "nosniff" } });
        if (path === "/") {
          return session ? redirect("/setup") : page(`${config.branding?.productName ?? "Spitzli Cloud"} Betrieb`,
            '<section><p>Melde dich mit deinem Staff-Konto an, um die Installation einzurichten.</p><a class="sz-button" data-variant="primary" href="/login">Anmelden</a></section>');
        }
        if (path === "/login") {
          // Every staff login is a fresh one (prompt=login, max_age=0), so its ID token can prove step-up.
          const login = await flow.begin(config.scopes, "login", 0);
          const target = url.searchParams.get("next") ?? "";
          const docs = target === "docs";
          const next = NEXT.test(target) ? target : undefined;
          return redirect(login.destination, sealCookie(config, cookies.login, { state: login.state, verifier: login.verifier, docs, ...(next ? { next } : {}) }, now() + 600, cookies.path));
        }
        if (path === "/api/auth/callback") {
          const login = openCookie<Login>(config, request, cookies.login);
          const state = url.searchParams.get("state") ?? "";
          const code = url.searchParams.get("code") ?? "";
          if (!login || !code || code.length > 1024 || !sameSecret(login.state, state)) return statusPage(400);
          const token = await flow.exchange(code, login.verifier, { idToken: true });
          if (!token) return statusPage(401);
          const verified = await configuration(token);
          if (!verified.ok) {
            const response = statusPage(verified.status);
            response.headers.append("Set-Cookie", clearCookie(cookies.login, cookies.path));
            return response;
          }
          const { idToken, ...session } = token;
          const next = login.docs ? "/docs" : login.next && NEXT.test(login.next) ? login.next : "/setup";
          return redirect(next, clearCookie(cookies.login, cookies.path), sealCookie(config, cookies.session, { ...session, csrf: random() }, token.expires, cookies.path),
            ...stepUpCookies(config, idToken));
        }
        if (path === "/settings") {
          if (!session) return redirect("/");
          return await settingsPage(request, config, fetcher, session);
        }
        if (path === "/updates") {
          if (!session) return redirect("/");
          if (!updates) return page("Updates", '<p>Die Update-Steuerung ist für diese Installation noch nicht eingerichtet.</p>', 404);
          const status = await updates.snapshot(session.accessToken);
          return typeof status === "number" ? statusPage(status) : updateView(status, session);
        }
        if (path === "/setup") {
          if (!session) return redirect("/");
          return await setup(session);
        }
        if (path === "/plugins") {
          if (!session) return redirect("/");
          const response = await fetcher(`${config.coreOrigin}/v1/operator/plugins`, {
            headers: { authorization: `Bearer ${session.accessToken}` },
            redirect: "error", signal: AbortSignal.timeout(6000),
          });
          return response.ok ? pluginList(await response.json()) : statusPage(response.status);
        }
        const target = pluginTarget(path);
        if (target) {
          if (!session) return redirect("/");
          const settings = await plugin(session, target);
          return typeof settings === "number" ? statusPage(settings) : pluginView(target, settings, session);
        }
      }
      const pluginInstance = request.method === "POST" ? pluginTarget(path) : undefined;
      if (request.method === "POST" && (path === "/settings" || path === "/setup" || path === "/logout" || path === "/updates" || pluginInstance)) {
        if (!session || request.headers.get("origin") !== config.origin) return statusPage(403);
        const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        if (contentType !== "application/x-www-form-urlencoded") return statusPage(400);
        const body = await request.arrayBuffer();
        if (body.byteLength > 4096) return statusPage(413);
        const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
        const csrf = form.get("csrf");
        if (typeof csrf !== "string" || !sameSecret(session.csrf, csrf)) return statusPage(403);
        if (path === "/settings") {
          const values = preferenceCookies(form, config.branding);
          return values ? redirect(path, ...values) : statusPage(400);
        }
        if (path === "/logout") return redirect("/", clearCookie(cookies.session, cookies.path), clearCookie(cookies.login, cookies.path),
          ...Array.from({ length: STEP_UP_PARTS }, (_, index) => clearCookie(`${cookies.stepUp}-${index}`, cookies.path)));
        if (path === "/updates") {
          const target = form.get("target"), current = form.get("current"), approval = form.get("approval");
          if (!updates || typeof target !== "string" || typeof current !== "string" || form.get("confirm") !== target ||
            !/^[0-9a-f]{40}$/.test(target) || !/^[0-9a-f]{40}$/.test(current) || typeof approval !== "string" || !/^[0-9a-f]{64}$/.test(approval)) return statusPage(400);
          const status = await updates.apply(session.accessToken, current, target, approval);
          return status === 202 ? redirect("/updates") : status === 412 ? page("Update erneut prüfen", '<p>Der Rollout-Stand hat sich geändert.</p><a href="/updates">Status prüfen</a>', 412) : statusPage(status);
        }
        const displayedRevision = form.get("revision");
        if (typeof displayedRevision !== "string" || !/^[0-9]{1,16}$/.test(displayedRevision)
          || !Number.isSafeInteger(Number(displayedRevision))) return statusPage(400);
        if (pluginInstance) {
          const current = await plugin(session, pluginInstance);
          if (typeof current === "number") return statusPage(current);
          if (Number(displayedRevision) !== current.revision ||
              (pluginInstance.namespace && (form.getAll("etag").length !== 1 || form.get("etag") !== current.etag))) return statusPage(412);
          const value = submitted(current, form);
          if (!value) return statusPage(400);
          const saved = await pluginConfiguration(session, pluginInstance, value, current.etag);
          return saved.ok ? redirect(path) : statusPage(saved.status);
        }
        const action = form.get("action");
        if (action === "saasActivate" || action === "saasDisable") {
          const status = await saasPanel(config.coreOrigin, fetcher, session).change(
            action === "saasActivate" ? "activate" : "disable", Number(displayedRevision), form.get("pin"),
          );
          return status === 200 ? redirect("/setup#saas") : await setup(session, status);
        }
        const existing = await configuration(session);
        if (!existing.ok) return statusPage(existing.status);
        const current = await snapshot(existing);
        if (Number(displayedRevision) !== current.revision) return statusPage(412);
        let settings: Record<string, unknown>;
        if (action === "workers") {
          const lanes = form.get("lanes");
          if (typeof lanes !== "string" || !/^[1-8]$/.test(lanes)) return statusPage(400);
          settings = { ...current.settings, worker_concurrency: Number(lanes) };
        } else if (action === "smtp") {
          const host = form.get("host"), port = form.get("port"), tls = form.get("tls");
          const sender_address = form.get("sender_address"), sender_name = form.get("sender_name"), credential_ref = form.get("credential_ref");
          if (typeof host !== "string" || typeof port !== "string" || !/^\d{1,5}$/.test(port) ||
            (tls !== "starttls" && tls !== "implicit") || typeof sender_address !== "string" ||
            typeof sender_name !== "string" || typeof credential_ref !== "string") return statusPage(400);
          settings = { ...current.settings, smtp: { host, port: Number(port), tls, sender_address, sender_name,
            ...(credential_ref ? { credential_ref } : {}) } };
        } else if (action === "placement") {
          const purpose = form.get("purpose");
          const backend = form.get("backend");
          const storage = record(current.settings.file_storage);
          const placement = record(storage.placement);
          if (typeof purpose !== "string" || typeof backend !== "string" ||
            !Object.hasOwn(placement, purpose) || !Object.hasOwn(record(storage.backends), backend)) return statusPage(400);
          settings = { ...current.settings, file_storage: {
            ...storage, placement: { ...placement, [purpose]: { ...record(placement[purpose]), default: backend } },
          } };
        } else return statusPage(400);
        const saved = await configuration(session, settings, current.revision);
        return saved.ok ? redirect("/setup") : statusPage(saved.status);
      }
      return page("Seite nicht gefunden", "<p>Prüfe die Adresse.</p>", 404, { parent: { href: "/", label: "Zum Betriebspanel" } });
    } catch {
      return statusPage(503);
    }
  });
  return basePath ? mountOperator(basePath, handle) : handle;
}

// Keep shell assets, nested panels and error pages in the same mount. Only
// root-relative browser destinations change; issuer and viewer URLs stay absolute.
function mountOperator(basePath: string, handle: (request: Request) => Promise<Response>) {
  const local = (value: string) => value.startsWith("/") && !value.startsWith("//");
  return async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname !== basePath && !url.pathname.startsWith(basePath + "/")) {
      return new Response(null, { status: 404 });
    }
    url.pathname = url.pathname.slice(basePath.length) || "/";
    const response = await handle(new Request(url, request));
    const location = response.headers.get("location");
    if (location && local(location)) response.headers.set("location", basePath + location);
    if (!response.headers.get("content-type")?.startsWith("text/html")) return response;
    const html = new HTMLRewriter();
    for (const attr of ["href", "src", "action", "formaction"]) {
      html.on(`[${attr}]`, {
        element(element) {
          const value = element.getAttribute(attr);
          if (value && local(value)) element.setAttribute(attr, basePath + value);
        },
      });
    }
    return html.transform(response);
  };
}

if (import.meta.main) {
  const path = Bun.argv[2];
  if (!path) throw new Error("Usage: bun apps/operator/server.ts PATH_TO_CONFIG_JSON");
  const config = loadConfig(path);
  if (config.bind !== "127.0.0.1" && config.bind !== "::1") throw new Error("Bind the operator panel to loopback");
  // URL encoding can triple the size of translated text supported by the API.
  const updateOrigin = process.env.SPITZLI_OPERATOR_UPDATES_ORIGIN;
  const updateToken = process.env.SPITZLI_OPERATOR_UPDATES_TOKEN_FILE;
  if (Boolean(updateOrigin) !== Boolean(updateToken)) throw new Error("Configure both update controller origin and token file");
  const updates = updateOrigin && updateToken ? updateControllerClient(updateOrigin, updateToken) : undefined;
  Bun.serve({ hostname: config.bind, port: config.port, maxRequestBodySize: 384 * 1024, fetch: createOperator(config, fetch, updates) });
}
