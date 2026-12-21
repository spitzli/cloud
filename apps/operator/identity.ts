import { identityLabel } from "./identity-labels.js";
import { gettext } from "./stripe-gettext.js";
import { t } from "../console/i18n.js";
import { identityHelp } from "./identity-help.js";
import { escaping as e, help, helpHeading, helpLabel, page } from "../console/view.js";
import type { ConsoleConfig, Fetch } from "../console/auth.js";

type Session = { accessToken: string; csrf: string };
type Option = { id: string; label: string };
type Group = { id: string; title: string; instance_only: boolean; locale: boolean; variants: Option[] };
type Catalog = { providerConsole?: string; instanceSettings: boolean; groups: Group[]; organizations: { id: string; name: string }[]; languages: string[] };
type Field = {
  key: string;
  label: string;
  kind: "boolean" | "number" | "duration" | "text" | "url" | "color" | "choices" | "list" | "translations";
  choices?: string[];
};
type Snapshot = {
  revision: string;
  settings: Record<string, unknown>;
  inherited: boolean;
  can_reset: boolean;
  fields: Field[];
  label: string;
};
type Select = { scope: string; group: Group; locale?: string; variant?: string };

const route = "/identity";
const api = "/v1/operator/identity";
const revisionFormat = /^[0-9a-f]{64}$/;

function result(status: number, root = false): Response {
  const details: Record<number, string> = {
    400: t("invalidIdentityInput"),
    401: t("staffSignInRequired"),
    403: t("identityDenied"),
    404: t("identityNotConfigured"),
    409: t("identityBusy"),
    412: t("identityChanged"),
    422: t("identityRejected"),
    502: t("identityUnconfirmed"),
  };
  return page(t("manageIdentity"), `<section><p>${e(details[status] ?? t("identityUnavailable"))}</p></section>`, status, { parent: root ? {href:"/plugins",label:gettext("Back to plugins")} : { href: route, label: t("backToIdentitySettings") } });
}

function selected(catalog: Catalog, input: URLSearchParams): Select | undefined {
  const scope = input.get("scope") || (catalog.instanceSettings ? "instance" : catalog.organizations[0]?.id);
  if (!scope || (scope === "instance" && !catalog.instanceSettings)) return;
  if (scope !== "instance" && !catalog.organizations.some(org => org.id === scope)) return;
  const group = catalog.groups.find(group => group.id === (input.get("group") || "login"));
  if (!group || (group.instance_only && scope !== "instance")) return;
  const locale = group.locale ? input.get("locale") || (catalog.languages.includes("de") ? "de" : catalog.languages[0]) : undefined;
  const variant = group.variants.length ? input.get("variant") || group.variants[0]?.id : undefined;
  if (group.locale && (!locale || !catalog.languages.includes(locale))) return;
  if (group.variants.length && !group.variants.some(item => item.id === variant)) return;
  return { scope, group, locale, variant };
}

function choiceQuery(selection: Select): URLSearchParams {
  const query = new URLSearchParams();
  if (selection.locale) query.set("locale", selection.locale);
  if (selection.variant) query.set("variant", selection.variant);
  return query;
}

function viewUrl(selection: Select): string {
  const query = choiceQuery(selection);
  query.set("scope", selection.scope);
  query.set("group", selection.group.id);
  return route + "?" + query.toString();
}

function select(name: string, label: string, options: Option[], selected: string, description: string): string {
  return `<div class="identity-picker">${helpLabel(name, label, description)}<select id="${e(name)}" name="${e(name)}">${options.map(option =>
    `<option value="${e(option.id)}"${option.id === selected ? " selected" : ""}>${e(option.label)}</option>`
  ).join("")}</select></div>`;
}

function input(catalog: Catalog, field: Field, value: unknown): string {
  field = { ...field, label: identityLabel(field.label) };
  const key = "field." + field.key;
  const description = identityHelp(field);
  const name = `name="${e(key)}" id="${e(key)}"`;
  const textValue = typeof value === "string" ? value : "";
  if (field.kind === "boolean") {
    return `<div class="help-label"><label class="identity-check"><input type="checkbox" ${name} value="true"${value === true ? " checked" : ""}> ${e(field.label)}</label>${help(field.label, description)}</div>`;
  }
  if (field.kind === "choices") {
    return select(key, field.label, (field.choices ?? []).map(item => ({ id: item, label: item })), textValue, description);
  }
  if (field.key === "organization") {
    return select(key, field.label, catalog.organizations.map(org => ({ id: org.id, label: org.name })), textValue, description);
  }
  if (field.key === "language") {
    return select(key, field.label, catalog.languages.map(id => ({ id, label: id })), textValue, description);
  }
  const label = helpLabel(key, field.label, description);
  if (field.kind === "translations" || field.kind === "list" || field.key === "text") {
    const text = field.kind === "translations" ? JSON.stringify(value ?? {}, null, 2)
      : field.kind === "list" ? (Array.isArray(value) ? value.join("\n") : "") : textValue;
    const hint = field.kind === "list" ? `<p class="notice">${t("oneEntryPerLine")}</p>` : "";
    return `${label}<textarea ${name} rows="${field.kind === "translations" ? 14 : 4}">${e(text)}</textarea>${hint}`;
  }
  const attributes = field.kind === "number" ? 'type="number" step="1" min="0"'
    : field.kind === "duration" ? 'placeholder="3600s"'
    : field.kind === "color" ? 'placeholder="#205c56"'
    : "";
  return `${label}<input ${name} ${attributes} value="${e(typeof value === "number" || typeof value === "string" ? value : "")}">`;
}

function submitted(snapshot: Snapshot, form: FormData): Record<string, unknown> | undefined {
  const change: Record<string, unknown> = {};
  for (const field of snapshot.fields) {
    const raw = form.get("field." + field.key);
    if (field.kind === "boolean") {
      if (raw !== null && raw !== "true") return;
      change[field.key] = raw === "true";
    } else {
      if (typeof raw !== "string") return;
      if (field.kind === "translations") {
        try {
          const value: unknown = JSON.parse(raw);
          if (!value || typeof value !== "object" || Array.isArray(value)) return;
          change[field.key] = value;
        } catch { return; }
      } else if (field.kind === "list") {
        change[field.key] = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      } else if (field.kind === "number") {
        if (!/^[0-9]{1,10}$/.test(raw)) return;
        change[field.key] = Number(raw);
      } else {
        change[field.key] = field.kind === "text" ? raw : raw.trim();
      }
    }
  }
  return Object.fromEntries(Object.entries(change).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(snapshot.settings[key])));
}

function view(catalog: Catalog, selection: Select, snapshot: Snapshot, session: Session): Response {
  const options = [...(catalog.instanceSettings ? [{ id: "instance", label: t("instance") }] : []),
    ...catalog.organizations.map(org => ({ id: org.id, label: org.name }))];
  const scope = select("scope", t("scope"), options, selection.scope, t("scopeHelp"));
  const scopes = `<form method="get" action="${route}">${scope}<button type="submit" class="secondary">${t("openScope")}</button></form>`;
  const groups = catalog.groups.filter(group => selection.scope === "instance" || !group.instance_only).map(group => {
    const location = new URLSearchParams({ scope: selection.scope, group: group.id });
    return `<a href="${route}?${e(location.toString())}"${group.id === selection.group.id ? ' aria-current="page"' : ""}>${e(identityLabel(group.title))}</a>`;
  }).join("");
  const groupOptions = selection.locale || selection.variant ? `<form method="get" action="${route}" class="identity-filters">
    <input type="hidden" name="scope" value="${e(selection.scope)}"><input type="hidden" name="group" value="${e(selection.group.id)}">
    ${selection.locale ? select("locale", t("language"), catalog.languages.map(id => ({ id, label: id })), selection.locale, t("languageHelp")) : ""}
    ${selection.variant ? select("variant", t("variantType"), selection.group.variants.map(item => ({ ...item, label: identityLabel(item.label) })), selection.variant, t("variantHelp")) : ""}
    <button class="secondary" type="submit">${t("openSelection")}</button></form>` : "";
  const formFields = snapshot.fields.map(field => input(catalog, field, snapshot.settings[field.key])).join("");
  const hidden = `<input type="hidden" name="csrf" value="${e(session.csrf)}"><input type="hidden" name="revision" value="${e(snapshot.revision)}">`;
  const inherited = snapshot.inherited && selection.scope !== "instance"
    ? `<p class="notice">${t("inheritedSettingsHint")}</p>` : "";
  return page(t("manageIdentity"), `
    <div class="identity-layout"><aside class="identity-nav">${scopes}<nav aria-label="${t("identitySettings")}">${groups}</nav></aside>
    <section class="identity-panel"><p class="notice">${e(options.find(option => option.id === selection.scope)?.label ?? "")}</p>${helpHeading(identityLabel(snapshot.label), selection.scope === "instance"
      ? t("instanceSettingsHelp")
      : t("organizationSettingsHelp"))}
      ${groupOptions}${inherited}
      <form class="identity-settings" method="post" action="${e(viewUrl(selection))}">${hidden}
        ${formFields}
        <div class="identity-save"><button type="submit">${t("save")}</button></div>
      </form>
      ${snapshot.can_reset && !snapshot.inherited
      ? `<details data-confirm><summary>${t("restoreDefault")}</summary><p>${t("thisWillRemoveYourOverride")}</p><form method="post" action="${e(viewUrl(selection))}">${hidden}<button class="secondary" type="submit" name="reset" value="true">${t("restoreDefault")}</button></form></details>` : ""}
    </section></div>`, 200, { parent: { href: "/setup", label: t("backToInstallation") } });
}

export async function identitySettings(
  config: ConsoleConfig, fetcher: Fetch, request: Request, session: Session,
  checkCsrf: (given: string, expected: string) => boolean,
): Promise<Response> {
  const requestUrl = new URL(request.url);
  if (request.method !== "GET" && request.method !== "POST") return result(405);
  let form: FormData | undefined;
  if (request.method === "POST") {
    const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (request.headers.get("origin") !== config.origin) return result(403);
    if (contentType !== "application/x-www-form-urlencoded") return result(400);
    form = await request.formData();
    const csrf = form.get("csrf");
    if (typeof csrf !== "string" || !checkCsrf(csrf, session.csrf)) return result(403);
  }
  const core = (path: string, method = "GET", headers: Record<string,string> = {}, payload?: object) =>
    fetcher(config.coreOrigin + path, {
      method, redirect: "error", signal: AbortSignal.timeout(method === "GET" ? 12_000 : 75_000),
      headers: { authorization: `Bearer ${session.accessToken}`, accept: "application/json", ...headers,
        ...(payload ? { "content-type": "application/json" } : {}) },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
  const resultCatalog = await core(api);
  if (resultCatalog.status===404 && !form && config.managedServices?.includes("zitadel")) {
    const staff=await core((config.operatorIam?"/v1/operator/me":"/v1/operator/saas"));
    if (!staff.ok || (await staff.json() as {namedStaff:boolean}).namedStaff!==true) return result(403,true);
    return page(gettext("Identity"),`<section><h2>ZITADEL</h2><p class="notice">${t("identityNotConfigured")}</p></section>
      <section class="provider-list"><h2>${gettext("Account and access")}</h2>
        <a class="pc-item" href="/settings"><span><strong>${gettext("Personal security")}</strong><small>${gettext("Password, MFA, passkeys and active sessions")}</small></span>→</a>
        <a class="pc-item" href="/customers"><span><strong>${t("customers")}</strong><small>${gettext("Invite customers and review their access")}</small></span>→</a>
      </section>`,200,{parent:{href:"/plugins",label:gettext("Back to plugins")}});
  }
  if (!resultCatalog.ok) return result(resultCatalog.status,true);
  const catalog = await resultCatalog.json() as Catalog;
  const selection = selected(catalog, requestUrl.searchParams);
  if (!selection) return result(400);
  const target = `${api}/${encodeURIComponent(selection.scope)}/${encodeURIComponent(selection.group.id)}?${choiceQuery(selection)}`;
  const read = await core(target);
  if (!read.ok) return result(read.status);
  const snapshot = await read.json() as Snapshot;
  if (!revisionFormat.test(snapshot.revision) || read.headers.get("etag") !== `"${snapshot.revision}"`) return result(502);
  if (!form) return view(catalog, selection, snapshot, session);
  if (form.get("revision") !== snapshot.revision) return result(412);
  const header = { "if-match": `"${snapshot.revision}"` };
  const reset = form.get("reset") === "true";
  const values = reset ? undefined : submitted(snapshot, form);
  if (!reset && !values) return result(400);
  if (values && !Object.keys(values).length) return view(catalog, selection, snapshot, session);
  const update = await core(target, reset ? "DELETE" : "PUT", header, values);
  return update.ok ? new Response(null, { status: 303, headers: { location: viewUrl(selection), "cache-control": "no-store" } })
    : result(update.status);
}
