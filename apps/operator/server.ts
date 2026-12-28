import { secretFieldScript } from "./secret-field.js";
import { createHash } from "node:crypto";
import { connectionTestScript } from "./connection-test.js";
import { directory, directoryScript } from "./directory.js";
import type { Installation } from "./plugin-client.js";
import { cloudflareScript } from "./cloudflare-view.js";
import { pickerScript } from "./hetzner-picker.js";
import { panelDestination, panelList, panelPages } from "../console/panel-pages.js";
import { passkeyScript } from "../console/self-service.js";
import { updateSecurity } from "../console/account-panels.js";
import { inventory } from "./inventory.js";
import { controlId, controlPanel, installationLinks } from "./plugin-control.js";
import { nativeNavigation, nativePanel } from "./native-panels.js";
import { preferenceCookies } from "../console/preferences.js";
import { settingsPage } from "../console/settings.js";
import { operatorIam, operatorJoin, personalAccess } from "./operator-iam.js";
import { operatorPermission, operatorRequestPermissions } from "./iam-access.js";
import { context, formatNumber, t } from "../console/i18n.js";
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
import { updateControllerClient, type OperatorUpdates } from "./update-controller.js";
import type { UpdateSnapshot } from "./updates.js";

function operatorCookies(config: ConsoleConfig) {
  // __Host- requires Path=/; keep narrower cookies host-only by omitting Domain.
  const prefix = config.basePath ? "__Secure-spitzli-operator" : "__Host-spitzli-operator";
  return {
    path: config.basePath || "/",
    login: `${prefix}-login`,
    session: `${prefix}-session`,
    join: `${prefix}-join`,
    stepUp: `${prefix}-step-up`,
  };
}

const STEP_UP_SECONDS = 600;
/** ID tokens can exceed one cookie; two parts hold about 5.6 KB and keep the request headers well below 16 KB. */
const STEP_UP_PARTS = 2;
const NEXT = /^(?:\/instances\/[1-9][0-9]{0,18}|\/plugins\/control\/[1-9][0-9]{0,18})$/;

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

function pluginList(value: unknown, services: string, installations: string): Response {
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
  const settings = links.length ? `<section>${helpHeading(t("approvedPlugins"), t("pluginListHelp"))}<ul>${links.join("")}</ul></section>` : "";
  return page("Plugins", installations + settings + services + panelList(), 200, { parent: { href: "/setup", label: t("backToInstallation") } });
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
  const text = status === 401 || status === 403 ? t("installationDenied")
    : status === 412 ? t("configurationChanged")
    : status === 409 ? t("existingFilesConflict")
    : status === 400 ? t("invalidConfiguration")
    : status === 404 ? t("pluginSettingsUnavailable")
    : t("configurationUnavailable");
  return page(t("configureInstallation"), `<section><p>${text}</p></section>`, status, { parent: { href: "/setup", label: t("backToWizard") } });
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
    boolean: t("pluginBooleanHelp"),
    enum: t("pluginChoiceHelp"),
    integer: t("pluginIntegerHelp"),
    number: t("pluginNumberHelp"),
    string: t("pluginTextHelp"),
    other: t("pluginStructuredHelp"),
  }[field.kind]);
  const name = `name="field.${e(field.name)}" id="${id}"`;
  switch (field.kind) {
    case "boolean":
      return `${label}<input type="checkbox" ${name} value="true"${value === true ? " checked" : ""}>`;
    case "enum":
      return `${label}<select ${name}><option value="">${t("default")}</option>${(field.options ?? []).map(option =>
        `<option value="${e(option)}"${option === value ? " selected" : ""}>${e(option)}</option>`).join("")}</select>`;
    case "other":
      return `${label}<p class="notice" id="${id}">${t("editableOnlyThroughTheOperatorAPI")} <code>${e(JSON.stringify(value ?? null))}</code></p>`;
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
    <section>${helpHeading(t("pluginSettings"), t("pluginSettingsHelp"))}<dl><dt>${t("providerInstance")} ${help(t("providerInstance"), t("pluginInstanceHelp"))}</dt><dd><code>${e(instance)}</code></dd><dt>Revision ${help("Revision", t("pluginRevisionHelp"))}</dt><dd>${formatNumber(plugin.revision)}</dd></dl>
    <form data-drawer="${t("editPlugin")}" method="post" action="${e(pluginPath(target))}"><input type="hidden" name="csrf" value="${e(session.csrf)}"><input type="hidden" name="revision" value="${plugin.revision}">${target.namespace ? `<input type="hidden" name="etag" value="${e(plugin.etag)}">` : ""}
      ${plugin.fields.map(field => input(field, plugin.configuration[field.name])).join("")}
      <p class="notice">${t("pluginCredentialsHint")}</p>
      <button type="submit">${t("saveSettings")}</button>
    </form></section>`, 200, { parent: { href: "/plugins", label: t("backToPlugins") } });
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
    ? `<p>${t("noStoragePurposesConfiguredYet")}</p>`
    : `<ul>${policies.map(([purpose, data]) => {
      const rule = record(data);
      return `<li>${e(purpose)} – ${e(typeof rule.default === "string" ? rule.default : t("workspaceRulesOnly"))}</li>`;
    }).join("")}</ul>
    <form data-drawer="${t("editStorageAssignments")}" method="post" action="/setup">${fields}
      ${helpLabel("purpose", t("storagePurpose"), t("storagePurposeHelp"))}<select required name="purpose" id="purpose">${policies.map(([name]) => `<option value="${e(name)}">${e(name)}</option>`).join("")}</select>
      ${helpLabel("backend", t("newDefaultBackend"), t("storageBackendHelp"))}<select required name="backend" id="backend"><option value="">${t("selectAnOption")}</option>${instances.map(name => `<option value="${e(name)}">${e(name)}</option>`).join("")}</select>
      <button name="action" value="placement">${t("saveStorageRule")}</button>
    </form>`;
  return page(t("setUpInstallation"), `
    <section>${helpHeading("Installation", t("installationHelp"))}<dl><dt>${t("database")} ${help(t("database"), t("databaseHelp"))}</dt><dd>${t("connected")}</dd><dt>${t("configurationRevision")} ${help(t("configurationRevision"), t("configurationRevisionHelp"))}</dt><dd>${formatNumber(current.revision)}</dd>
      ${plugin ? `<dt>${t("pluginSettings")} ${help(t("pluginSettings"), t("defaultPluginHelp"))}</dt><dd><a href="/plugins/default">${e(plugin)}</a></dd>` : ""}</dl></section>
    ${saas}
    <section>${helpHeading(t("provisioningWorker"), t("workerHelp"))}<form data-drawer="${t("editWorker")}" method="post" action="/setup">${fields}
      ${helpLabel("worker-concurrency", t("concurrentJobs"), t("concurrencyHelp"))}<input id="worker-concurrency" name="lanes" type="number" min="1" max="8" value="${saved}" required>
      <p class="notice">${t("workerRestartHint")}</p>
      <button name="action" value="workers">${t("saveWorkerSetting")}</button>
    </form></section>
    <section>${helpHeading(t("outgoingEmail"), t("emailHelp"))}<form data-drawer="${t("editOutgoingEmail")}" method="post" action="/setup">${fields}
      ${helpLabel("smtp-host", t("smtpHost"), t("smtpHostHelp"))}<input id="smtp-host" name="host" value="${e(fieldValue(smtp.host))}" required maxlength="253">
      ${helpLabel("smtp-port", "Port", t("smtpPortHelp"))}<input id="smtp-port" name="port" type="number" min="1" max="65535" value="${e(fieldValue(smtp.port, '587'))}" required>
      ${helpLabel("smtp-tls", t("encryption"), t("encryptionHelp"))}<select id="smtp-tls" name="tls"><option value="starttls">STARTTLS</option><option value="implicit" ${smtp.tls === 'implicit' ? 'selected' : ''}>${t("implicitTLS")}</option></select>
      ${helpLabel("smtp-from", t("senderEmailAddress"), t("senderAddressHelp"))}<input id="smtp-from" name="sender_address" type="email" value="${e(fieldValue(smtp.sender_address))}" required>
      ${helpLabel("smtp-name", t("senderName"), t("senderNameHelp"))}<input id="smtp-name" name="sender_name" value="${e(fieldValue(smtp.sender_name))}" required maxlength="100">
      ${helpLabel("smtp-ref", t("secretReference"), t("secretReferenceHelp"))}<input id="smtp-ref" name="credential_ref" value="${e(fieldValue(smtp.credential_ref))}" maxlength="64">
      <button name="action" value="smtp">${t("saveSMTPProfile")}</button>
    </form></section>
    <section>${helpHeading(t("storageAssignments"), t("storageHelp"))}${purposes}</section>
  `, status, { logout: { csrf: session.csrf } });
}

function updateView(snapshot: UpdateSnapshot, session: Session) {
  const versions = snapshot.components.map(component => `<dt>${e(component.title)}</dt><dd>${e(component.version)}</dd>`).join("");
  const cards = snapshot.candidates.map(candidate => `<section>
    ${helpHeading(t("availableUpdate"), t("availableUpdateHelp"))}
    <ul>${candidate.changes.map(change => `<li>${e(change.title)} · ${e(change.installed ?? t("new"))} → ${e(change.available)}</li>`).join("")}</ul>
    <p>${t("approvedDeploymentCommit")} <code>${e(candidate.revision)}</code></p>
    <form data-drawer="${t("reviewUpdate")}" method="post" action="/updates">
      <input type="hidden" name="csrf" value="${e(session.csrf)}">
      <input type="hidden" name="current" value="${e(snapshot.installed ?? '')}">
      <input type="hidden" name="target" value="${e(candidate.revision)}">
      <input type="hidden" name="approval" value="${e(candidate.approval)}">
      <div class="help-label"><label class="identity-check"><input type="checkbox" name="confirm" value="${e(candidate.revision)}" required> ${t("confirmRollout")}</label>${help(t("confirmRollout"), t("rolloutHelp"))}</div>
      <button type="submit">${t("startUpdate")}</button>
    </form></section>`).join("");
  const state = snapshot.phase === "rolling" ? t("rolloutPending")
    : snapshot.phase === "blocked" ? t("rolloutNeedsReview")
    : snapshot.candidates.length ? t("rolloutAvailable") : t("noUpdates");
  return page("Updates", `<nav><a href="/updates">${t("checkStatus")}</a></nav>
    <section>${helpHeading(t("installedVersions"), t("installedVersionsHelp"))}<p>${e(state)}</p>${snapshot.installed ? `<p>${t("commitConfirmedByFleet")} <code>${e(snapshot.installed)}</code></p>` : ''}${versions ? `<dl>${versions}</dl>` : ''}</section>${cards}`, 200, { parent: { href: "/setup", label: t("backToInstallation") } });
}

const operatorScript = [copyScript, secretFieldScript, directoryScript, connectionTestScript].join("\n");
const operatorScriptVersion = createHash("sha256").update(operatorScript).update(pickerScript).digest("hex").slice(0,16);

export function createOperator(config: ConsoleConfig, fetcher: Fetch = fetch, updates?: OperatorUpdates) {
  const basePath = operatorBasePath(config.basePath);
  const cookies = operatorCookies(config);
  const flow = authorizationCode(config, fetcher, `${config.origin}${basePath}/api/auth/callback`);
  const resumable = (path: string) => {
    const panel = nativePanel(config, path);
    return (config.operatorIam && ["/iam","/iam/join","/updates","/plugins/hetzner/settings","/plugins/cloudflare/settings","/plugins/stripe/connect"].includes(path)) || path === "/settings" || panelDestination("operator", config, path) || NEXT.test(path) || (panel?.kind === "form" && panel.stepUp && panel.path === path);
  };
  const meUrl=config.coreOrigin+"/v1/operator/me";
  const identityUrl=config.operatorIam?meUrl:config.coreOrigin+"/v1/operator/config";
  function me(token:string,required:string[]=[],proof?:string){
    return fetcher(meUrl,{headers:{authorization:"Bearer "+token,
      ...(required.length?{"x-spitzli-require":required.join(",")}:{ }),
      ...(proof?{"x-spitzli-step-up":proof}:{})},signal:AbortSignal.timeout(6000),redirect:"error",cache:"no-store"});
  }
  async function access(response:Response,required:string[]=[]) {
    const data=await response.json() as {permissions?:unknown};
    if(!Array.isArray(data.permissions)||!data.permissions.includes("operator.console.read")) throw new Error("Missing membership");
    if(!data.permissions.every((value:unknown):value is string=>typeof value==="string"))throw new Error("Invalid permissions");
    const permissions=new Set<string>(data.permissions);
    if (!required.every(key=>permissions.has(key))) throw new Error("Unconfirmed operator permission");
    const allowed=(href:string)=>href==="/settings" || href==="/iam/access" || (href==="/iam?tab=services"?permissions.has("operator.iam.manage"):href==="/iam?tab=activity"?permissions.has("operator.audit.read"):
      href==="/iam"||href.startsWith("/iam?")?permissions.has("operator.iam.read"):permissions.has(operatorPermission("GET",href)));
    const home=allowed("/setup")?"/setup":"/iam/access";
    return {allowed,home,permissions:[...permissions]};
  }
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

  const handle = withShell({
    branding: config.branding,
    pluginNavigation: () => nativeNavigation(config), scriptVersion:operatorScriptVersion,
    fallbackLocale: path => path === "/iam" || path === "/iam/join" || path === "/settings" || path === "/docs" || controlId(path) ||
      path === "/plugins" || path.startsWith("/plugins/ui/") || path === "/plugins/pages.json" || nativePanel(config, path)?.english(config) ? "en" : undefined,
    operator: true, accounts: false, updates: !!updates,
  }, async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      if (request.method === "GET" && path === "/account/passkey.js") return new Response(passkeyScript,{headers:{"Content-Type":"text/javascript; charset=utf-8","X-Content-Type-Options":"nosniff"}});
      if (request.method === "GET" && path === "/cloudflare-settings.js" && config.cloudflareLive) return new Response(cloudflareScript,
        {headers:{"Content-Type":"text/javascript; charset=utf-8","Cache-Control":"no-cache","X-Content-Type-Options":"nosniff"}});
      if (request.method === "GET" && path === "/hetzner-types.js") return new Response(pickerScript,
        {headers:{"Content-Type":"text/javascript; charset=utf-8","Cache-Control":"no-cache","X-Content-Type-Options":"nosniff"}});
      const managedId = controlId(path);
      const session = openCookie<Session>(config, request, cookies.session);
      const iamRoute=config.operatorIam && (path==="/iam"||path==="/iam/join");
      const joining=iamRoute && path==="/iam/join";
      const current=joining?openCookie<Session>(config,request,cookies.join)??session:session;
      let rights:Awaited<ReturnType<typeof access>>|undefined;
      const shell=context.getStore();
      if(config.operatorIam&&shell)shell.operatorAccess=()=>false;
      if(config.operatorIam && session && !joining &&
         !["/login","/api/auth/callback","/logout","/copy.js","/editor.js"].includes(path)){
        const required=iamRoute||path==="/"||path==="/settings"||path==="/iam/access"?["operator.console.read"]:await operatorRequestPermissions(request);
        const json=path.endsWith(".json")||path.endsWith("/context");
        const callback=path==="/plugins/stripe/connect/oauth/callback";
        const resume=callback?"/plugins/stripe/connect":path.replace(/\.json$/,"");
        const login="/login"+(resumable(resume)?"?next="+encodeURIComponent(resume):"");
        const reject=(status:number)=>{
          const message=status===428?t("deniedRecentMFARequired"):status===401?t("signInRequired"):status===403?t("accessDenied"):t("profileUnavailable");
          const response=json?Response.json({error:message},{status,headers:{"Cache-Control":"no-store"}}):
            status===401?redirect(login):page("IAM",`<section><p role="alert">${e(message)}</p>
            <a href="${e(login)}">${t("signIn")}</a></section>`,status,{logout:{csrf:session.csrf}});
          if(callback)response.headers.append("Set-Cookie",clearCookie("stripe_connect_browser",basePath+path));
          if(status===401)response.headers.append("Set-Cookie",clearCookie(cookies.session,cookies.path));
          return response;
        };
        if(!required.length)return reject(403);
        const needsMfa=required.some(key=>key.endsWith(".credentials")||key==="operator.updates.manage");
        const verification=await me(session.accessToken,required,needsMfa?openStepUp(config,request)?.idToken:undefined).catch(()=>undefined);
        if(!verification?.ok)return reject(verification&&[401,403,428].includes(verification.status)?verification.status:503);
        rights=await access(verification,required);
        if(shell){
          shell.operatorAccess=rights.allowed;
          shell.operatorPermissions=new Set(rights.permissions);
          const tab=url.searchParams.get("tab");
          if(path==="/iam" && tab && ["activity","groups","roles","services"].includes(tab)) shell.path=path+"?tab="+tab;
        }
      }
      if(config.operatorIam&&path==="/iam/access"){
        if(request.method!=="GET")return statusPage(405);
        if(!session||!rights)return redirect("/login");
        return personalAccess(rights.permissions,session.csrf);
      }
      if(iamRoute){
        if(!current)return redirect("/login?next="+encodeURIComponent(path));
        let body:FormData|undefined;
        if(request.method==="POST"){
          if(request.headers.get("origin")!==config.origin||request.headers.get("content-type")?.split(";",1)[0]?.trim()!=="application/x-www-form-urlencoded")return statusPage(403);
          const raw=await request.arrayBuffer();
          if(raw.byteLength>65536)return statusPage(413);
          body=await new Response(raw,{headers:{"content-type":"application/x-www-form-urlencoded"}}).formData();
          const csrf=body.get("csrf");
          if(body.getAll("csrf").length!==1||typeof csrf!=="string"||!sameSecret(current.csrf,csrf))return statusPage(403);
        }else if(request.method!=="GET")return statusPage(405);
        const result=await (joining?operatorJoin:operatorIam)(config,fetcher,request,current,openStepUp(config,request)?.idToken,body);
        if(joining && result.status===303){
          const verified=await me(current.accessToken);
          if(!verified.ok)return statusPage(verified.status);
          const {home}=await access(verified);
          return redirect(home,clearCookie(cookies.join,cookies.path),
            sealCookie(config,cookies.session,{accessToken:current.accessToken,csrf:random()},current.expires,cookies.path),
            ...Array.from({ length: STEP_UP_PARTS }, (_, index) => clearCookie(`${cookies.stepUp}-${index}`, cookies.path)));
        }
        return result;
      }
      const external = await panelPages("operator", config, fetcher, request, session,
        () => redirect("/login?next=" + encodeURIComponent(path), clearCookie(cookies.session, cookies.path)));
      if (external) return external;
      const panel = nativePanel(config, path);
      if (panel && (panel.kind === "selfValidated" || request.method === "GET")) {
        if (!session) return redirect("/");
        return await panel.handle({ config, fetcher, request, session });
      }
      const nativeForm = panel?.kind === "form" && panel.path === path ? panel : undefined;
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
          const verified = session ? await fetcher(identityUrl, {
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
            : referencePage(`${config.branding?.productName ?? "Spitzli Cloud"} ${t("operatorAPI")}`, config.branding, operatorReference.paths);
        }
        if (path === "/editor.js") return new Response(editorBundle(), { headers: {
          "Content-Type": "text/javascript; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=3600", Vary: "Cookie, Accept-Language",
        } });
        if (path === "/copy.js") return new Response(operatorScript, { headers: { "Cache-Control":"private, no-cache", Vary: "Cookie, Accept-Language", "content-type": "text/javascript; charset=utf-8", "x-content-type-options": "nosniff" } });
        if (path === "/") {
          return session ? redirect(rights?.home??"/setup") : page(`${config.branding?.productName ?? "Spitzli Cloud"} ${t("operations")}`,
            `<section><p>${t("operatorSignInHint")}</p><a class="sz-button" data-variant="primary" href="/login">${t("signIn")}</a></section>`);
        }
        if (path === "/login") {
          // Every staff login is a fresh one (prompt=login, max_age=0), so its ID token can prove step-up.
          const login = await flow.begin(config.scopes, "login", 0);
          const target = url.searchParams.get("next") ?? "";
          const docs = target === "docs";
          const next = resumable(target) ? target : undefined;
          return redirect(login.destination, sealCookie(config, cookies.login, { state: login.state, verifier: login.verifier, docs, ...(next ? { next } : {}) }, now() + 600, cookies.path));
        }
        if (path === "/api/auth/callback") {
          const login = openCookie<Login>(config, request, cookies.login);
          const state = url.searchParams.get("state") ?? "";
          const code = url.searchParams.get("code") ?? "";
          if (!login || !code || code.length > 1024 || !sameSecret(login.state, state)) return statusPage(400);
          const token = await flow.exchange(code, login.verifier, { idToken: true });
          if (!token) return statusPage(401);
          if(config.operatorIam && login.next==="/iam/join"){
            const expires=Math.min(token.expires,now()+600);
            return redirect("/iam/join",clearCookie(cookies.login,cookies.path),
              sealCookie(config,cookies.join,{accessToken:token.accessToken,csrf:random()},expires,cookies.path));
          }
          const verified = config.operatorIam?await me(token.accessToken):await configuration(token);
          if (!verified.ok) {
            const response = statusPage(verified.status);
            response.headers.append("Set-Cookie", clearCookie(cookies.login, cookies.path));
            return response;
          }
          const { idToken, ...session } = token;
          const scope=config.operatorIam?await access(verified):undefined;
          const next = login.docs ? "/docs" : login.next && resumable(login.next) && (!scope||scope.allowed(login.next)) ? login.next : scope?.home??"/setup";
          return redirect(next, ...(config.operatorIam?[clearCookie(cookies.join,cookies.path)]:[]), clearCookie(cookies.login, cookies.path), sealCookie(config, cookies.session, { ...session, csrf: random() }, token.expires, cookies.path),
            ...stepUpCookies(config, idToken));
        }
        if (path === "/settings") {
          if (!session) return redirect("/");
          return await settingsPage(request, config, fetcher, session);
        }
        if (path === "/updates") {
          if (!session) return redirect("/");
          if (!updates) return page("Updates", `<p>${t("updatesNotConfigured")}</p>`, 404);
          const status = await updates.snapshot(session.accessToken,config.operatorIam?openStepUp(config,request)?.idToken:undefined);
          return typeof status === "number" ? statusPage(status) : updateView(status, session);
        }
        if (path === "/setup") {
          if (!session) return redirect("/");
          return await setup(session);
        }
        if (managedId) {
          if (!session) return redirect("/");
          return await controlPanel(config, fetcher, request, managedId, session);
        }
        if (path === "/plugins") {
          if (!session) return redirect("/");
          const response = await fetcher(`${config.coreOrigin}/v1/operator/plugins`, {
            headers: { authorization: `Bearer ${session.accessToken}` },
            redirect: "error", signal: AbortSignal.timeout(6000),
          });
          if (!response.ok) return statusPage(response.status);
          const data: unknown = await response.json();
          let installed:readonly Installation[]|undefined;
          const installations = record(data).controlPlane === true
            ? await installationLinks(config, fetcher, session.accessToken, items=>{installed=items}) : "";
          return pluginList(data, await inventory(config,fetcher,session.accessToken,rights?.allowed)+directory(config,installed), installations);
        }
        const target = pluginTarget(path);
        if (target) {
          if (!session) return redirect("/");
          const settings = await plugin(session, target);
          return typeof settings === "number" ? statusPage(settings) : pluginView(target, settings, session);
        }
      }
      const pluginInstance = request.method === "POST" ? pluginTarget(path) : undefined;
      if (request.method === "POST" && (path === "/settings" || path === "/setup" || path === "/logout" || path === "/updates" || nativeForm || managedId || pluginInstance)) {
        if (!session || request.headers.get("origin") !== config.origin) return statusPage(403);
        const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        if (contentType !== "application/x-www-form-urlencoded") return statusPage(400);
        const body = await request.arrayBuffer();
        if (body.byteLength > (nativeForm || managedId || path === "/settings" ? 384 * 1024 : 4096)) return statusPage(413);
        const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
        const csrf = form.get("csrf");
        if (typeof csrf !== "string" || !sameSecret(session.csrf, csrf)) return statusPage(403);
        if (managedId) {
          if (form.getAll("csrf").length !== 1) return statusPage(400);
          return await controlPanel(config, fetcher, request, managedId, session, openStepUp(config, request)?.idToken, form);
        }
        if (nativeForm) {
          if (form.getAll("csrf").length !== 1) return statusPage(400);
          const proof = nativeForm.stepUp ? openStepUp(config, request)?.idToken : undefined;
          return await nativeForm.handle({ config, fetcher, request, session }, form, proof);
        }
        if (path === "/settings") {
          if (form.has("security")) return await updateSecurity(config,session,fetcher,path,form);
          const values = preferenceCookies(form, config.branding);
          return values ? redirect(path, ...values) : statusPage(400);
        }
        if (path === "/logout") return redirect("/", clearCookie(cookies.session, cookies.path), ...(config.operatorIam?[clearCookie(cookies.join,cookies.path)]:[]), clearCookie(cookies.login, cookies.path),
          ...Array.from({ length: STEP_UP_PARTS }, (_, index) => clearCookie(`${cookies.stepUp}-${index}`, cookies.path)));
        if (path === "/updates") {
          const target = form.get("target"), current = form.get("current"), approval = form.get("approval");
          if (!updates || typeof target !== "string" || typeof current !== "string" || form.get("confirm") !== target ||
            !/^[0-9a-f]{40}$/.test(target) || !/^[0-9a-f]{40}$/.test(current) || typeof approval !== "string" || !/^[0-9a-f]{64}$/.test(approval)) return statusPage(400);
          const status = await updates.apply(session.accessToken, current, target, approval,config.operatorIam?openStepUp(config,request)?.idToken:undefined);
          return status === 202 ? redirect("/updates") : status === 412 ? page(t("checkUpdateAgain"), `<p>${t("theRolloutStatusHasChanged")}</p><a href="/updates">${t("checkStatus")}</a>`, 412) : statusPage(status);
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
      return page(t("pageNotFound"), `<p>${t("checkTheAddress")}</p>`, 404, { parent: { href: "/", label: t("backToOperatorPanel") } });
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
    for (const attr of ["href", "src", "action", "formaction", "data-context"]) {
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
