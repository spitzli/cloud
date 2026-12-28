import { catalogHelp } from "./setup-help.js";
import type { ConsoleConfig, Fetch } from "../console/auth.js";
import { escaping as e, fail, go, page } from "../console/view.js";
import { formatNumber } from "../console/i18n.js";
import { gettext } from "./plugin-gettext.js";
import { controls, copy, one, parseFields, results } from "./plugin-fields.js";
import {
  type Command,
  type Installation,
  type Method,
  type Release,
  PluginError,
  installationId,
  isObject,
  operationId,
  operatorClient,
} from "./plugin-client.js";

const prefix = "/plugins/control/";
const path = (p: Installation) => prefix + p.id;
export function controlId(route: string): string | undefined {
  const id = route.slice(prefix.length);
  return route.startsWith(prefix) && installationId(id) ? id : undefined;
}
function state(p: Installation) {
  const labels = {
    active: gettext("Active"),
    disabled: gettext("Disabled"),
    available: gettext("Available"),
    uninstalled: gettext("Uninstalled"),
  };
  return `<span class="pc-state" data-state="${p.state}">${labels[p.state]}</span>`;
}
function scope(p: Installation) {
  const labels: Record<string, string> = {
    installation: gettext("Installation"),
    organization: gettext("Organization"),
    workspace: gettext("Workspace"),
    project: gettext("Project"),
    app: gettext("Application"),
  };
  return `${labels[p.scope.kind]} ${p.scope.id ? `<code>${p.scope.id}</code>` : ""}`;
}

export async function installationLinks(config: ConsoleConfig, fetcher: Fetch, accessToken: string, loaded?: (items: readonly Installation[])=>void) {
  try {
    const items = await operatorClient({ origin: config.coreOrigin, fetcher, accessToken }).catalog();
    loaded?.(items);
    if (!items.length) return "";
    return `<section class="pc-panel"><h2>${gettext("Plugin installations")}</h2>${items
      .map(
        (p) =>
          `<a class="pc-item" href="${path(p)}"><span><strong>${e(copy(p, p.title))}</strong> · ${e(p.version)}
      <small>${scope(p)} · ${gettext("ID")} ${p.id}</small></span>${state(p)}</a>`,
      )
      .join("")}</section>`;
  } catch (error) {
    if (error instanceof PluginError && [401, 403, 404].includes(error.status)) return "";
    return `<section role="alert">${gettext("Plugin discovery is unavailable.")}</section>`;
  }
}

function options(values: string[], selected: string[]) {
  return values
    .map((v) => `<option value="${e(v)}"${selected.includes(v) ? " selected" : ""}>${e(v)}</option>`)
    .join("");
}

function form(p: Installation, csrf: string, method: Method, label: string, content = "", confirm = true) {
  return `<form class="pc-form" method="post" action="${path(p)}">
    <input type="hidden" name="csrf" value="${e(csrf)}">
    <input type="hidden" name="revision" value="${p.revision}">
    <input type="hidden" name="source" value="${p.digest}">
    <input type="hidden" name="operationId" value="${operationId()}">
    <input type="hidden" name="method" value="${method}">
    ${content}
    ${confirm ? `<label class="check"><input type="checkbox" required name="confirm" value="${method}">${method === "uninstall" ? gettext("I understand this permanently retires the installation.") : gettext("Confirm this change")}</label>` : ""}
    <button type="submit"${method === "uninstall" ? ' class="pc-destructive"' : ""}>${e(label)}</button></form>`;
}

function settings(p: Installation, release: Release, csrf: string) {
  const upgrade = p.digest !== release.digest;
  const aliases = release.secretSlots
    .map((name, i) => {
      const selected = p.secrets[name];
      const value = selected && release.secretAliases.includes(selected) ? [selected] : [];
      return `<label>${e(name)}<select required name="slot_${i}"><option value="">${gettext("Not set")}</option>${options(release.secretAliases, value)}</select></label>`;
    })
    .join("");
  const fields = controls(p, release.settingsSchema, upgrade ? {} : p.settings);
  return form(
    p,
    csrf,
    upgrade ? "upgrade" : "configure",
    upgrade ? gettext("Apply release") : gettext("Save settings"),
    `
    <input type="hidden" name="target" value="${release.digest}">
    ${upgrade ? `<p>${gettext("Review every setting and secret binding before replacing the release.")}</p><code>${release.digest}</code>` : ""}
    ${fields}
    ${
      aliases
        ? `<fieldset><legend>${gettext("Secret bindings")}</legend>
      <p class="notice">${gettext("Select approved aliases. Never enter a credential or a file path.")} ${catalogHelp(p.plugin)}</p><div class="pc-grid">${aliases}</div></fieldset>`
        : ""
    }
    ${!fields && !aliases ? gettext("This release has no editable settings.") : ""}`,
  );
}

function overview(p: Installation, csrf: string) {
  const permissions = p.permissions
    .map(
      (value) =>
        `<label class="check"><input type="checkbox" name="grant" value="${e(value)}"${p.grants.includes(value) ? " checked" : ""}><code>${e(value)}</code></label>`,
    )
    .join("");
  const details = `<dl><dt>${gettext("Scope")}</dt><dd>${scope(p)}</dd>
      <dt>${gettext("Version")}</dt><dd>${e(p.version)}</dd>
      <dt>${gettext("Release digest")}</dt><dd><code>${p.digest}</code></dd>
      <dt>${gettext("Granted permissions")}</dt><dd>${p.grants.length ? p.grants.map((g) => `<code>${e(g)}</code>`).join(" · ") : gettext("None")}</dd></dl>`;
  const content =
    p.state === "available"
      ? form(p, csrf, "install", gettext("Install plugin"))
      : p.state === "active"
        ? form(p, csrf, "disable", gettext("Disable plugin"))
        : p.state === "disabled"
          ? form(
              p,
              csrf,
              "activate",
              gettext("Activate plugin"),
              permissions
                ? `<fieldset><legend>${gettext("Grant permissions")}</legend>${permissions}</fieldset>`
                : "",
            )
          : gettext("This installation has been retired.");
  return `<section><h2>${gettext("Overview")}</h2>${details}${content}</section>`;
}
function binding(p: Installation, csrf: string, items: Installation[]) {
  const list = p.requirements
    .map((r, i) => {
      const selected = p.dependencies[r.name] ?? [];
      const choices = r.choices
        .map((id) => {
          const item = items.find((v) => v.id === id);
          const label = item ? e(copy(item, item.title)) + " · " + e(item.version) + " · " + id : id;
          return `<label class="check"><input type="${r.multiple ? "checkbox" : "radio"}" name="dep_${i}" value="${id}"${selected.includes(id) ? " checked" : ""}>${label}</label>`;
        })
        .join("");
      return `<fieldset><legend>${e(r.name)} · ${e(r.kind)}</legend><small>${r.optional ? gettext("Optional") : gettext("Required")}</small>
      ${choices || `<p>${gettext("No approved provider is available.")}</p>`}
      ${r.optional && !r.multiple ? `<label><input type="radio" name="dep_${i}" value=""${!selected.length ? " checked" : ""}>${gettext("None")}</label>` : ""}</fieldset>`;
    })
    .join("");
  return `<section><h2>${gettext("Dependencies")}</h2>${form(p, csrf, "bind", gettext("Save bindings"), list)}</section>`;
}

function render(p: Installation, csrf: string, items: Installation[], url: URL, notice = "") {
  const tabs: Record<string, string> = { overview: gettext("Overview") };
  if (p.state === "disabled") {
    tabs.configuration = gettext("Settings");
    if (p.requirements.length) tabs.dependencies = gettext("Dependencies");
    if (p.releases.some((v) => v.digest !== p.digest)) tabs.releases = gettext("Releases");
    tabs.uninstall = gettext("Uninstall");
  }
  if (p.state === "active") tabs.actions = gettext("Actions");
  if (["disabled", "active"].includes(p.state)) tabs.diagnostics = gettext("Diagnostics");
  const current = url.searchParams.get("tab") ?? "overview";
  const tab = Object.hasOwn(tabs, current) ? current : "overview";
  const nav = Object.entries(tabs)
    .map(
      ([key, label]) => `<a href="${path(p)}?tab=${key}"${tab === key ? ' aria-current="page"' : ""}>${label}</a>`,
    )
    .join("");
  let body = "";
  switch (tab) {
    case "configuration":
      body = `<section><h2>${tabs.configuration}</h2>${settings(p, p, csrf)}</section>`;
      break;
    case "dependencies":
      body = binding(p, csrf, items);
      break;
    case "uninstall":
      body = `<section class="warning"><h2>${tabs.uninstall}</h2>${form(p, csrf, "uninstall", gettext("Uninstall plugin"))}</section>`;
      break;
    case "releases": {
      const versions = p.releases.filter((r) => r.digest !== p.digest);
      const target = versions.find((r) => r.digest === url.searchParams.get("release")) ?? versions[0]!;
      body = `<section><h2>${tabs.releases}</h2><nav>${versions.map((r) => `<a href="${path(p)}?tab=releases&amp;release=${r.digest}"${r === target ? ' aria-current="page"' : ""}>${e(r.version)}</a>`).join("")}</nav>
        ${settings(p, target, csrf)}</section>`;
      break;
    }
    case "actions": {
      const actions = p.actions.filter((a) => p.grants.includes(a.permission));
      body =
        actions
          .map(
            (
              a,
            ) => `<section><h2>${e(copy(p, a.title))}</h2><p class="notice"><code>${e(a.permission)}</code> · ${a.write ? gettext("Write") : gettext("Read")}</p>
        ${form(p, csrf, "invoke", gettext("Run action"), `<input type="hidden" name="action" value="${e(a.name)}">${controls(p, a.inputSchema, {})}`, a.write)}</section>`,
          )
          .join("") || `<section>${gettext("No actions have been granted.")}</section>`;
      break;
    }
    case "diagnostics":
      body = `<section><h2>${tabs.diagnostics}</h2>${form(p, csrf, "diagnostics", gettext("Check connection"), "", false)}</section>`;
      break;
    default:
      body = overview(p, csrf);
  }
  return page(
    copy(p, p.title),
    `<div class="pc-panel"><div class="pc-header">${state(p)}<code>${e(p.plugin)}</code>
    <small>${gettext("ID")} ${p.id} · ${gettext("Revision")} ${formatNumber(p.revision)}</small></div>
    <nav class="pc-tabs" aria-label="${gettext("Plugin navigation")}">${nav}</nav>
    ${notice}${body}</div>`,
    200,
    { parent: { href: "/plugins", label: gettext("Back to plugins") } },
  );
}

function selections(form: FormData, key: string, approved: string[]): string[] {
  const values = form.getAll(key);
  if (
    !values.every((v): v is string => typeof v === "string" && approved.includes(v)) ||
    new Set(values).size !== values.length
  )
    throw new PluginError(400);
  return values;
}

function submission(p: Installation, form: FormData): Command {
  const method = one(form, "method");
  const op = one(form, "operationId");
  if (!/^[a-f0-9]{32}$/.test(op)) throw new PluginError(400);
  if (one(form, "source") !== p.digest || one(form, "revision") !== String(p.revision)) throw new PluginError(409);
  const base = { operationId: op, revision: p.revision };
  if (method === "diagnostics" && ["active", "disabled"].includes(p.state)) return { ...base, method };
  if (method === "invoke" && p.state === "active") {
    const name = one(form, "action");
    const a = p.actions.find((v) => v.name === name);
    if (!a || !p.grants.includes(a.permission)) throw new PluginError(403);
    if (a.write && one(form, "confirm") !== method) throw new PluginError(400);
    return { ...base, method, action: a.name, input: parseFields(a.inputSchema, form) };
  }
  if (one(form, "confirm") !== method) throw new PluginError(400);
  if (p.state === "available" && method === "install") return { ...base, method, digest: p.digest };
  if (p.state === "active" && method === "disable") return { ...base, method };
  if (p.state !== "disabled") throw new PluginError(409);
  switch (method) {
    case "uninstall":
      return { ...base, method };
    case "activate":
      return { ...base, method, grants: selections(form, "grant", p.permissions) };
    case "configure":
    case "upgrade": {
      const target = one(form, "target");
      const r = method === "configure" ? p : p.releases.find((v) => v.digest === target && target !== p.digest);
      if (!r || r.digest !== target) throw new PluginError(409);
      const secrets: Record<string, string> = {};
      r.secretSlots.forEach((slot, i) => {
        const value = one(form, "slot_" + i);
        if (!value) throw new PluginError(422);
        if (!r.secretAliases.includes(value)) throw new PluginError(400);
        Object.defineProperty(secrets, slot, { enumerable: true, value });
      });
      const settings = parseFields(r.settingsSchema, form, method === "configure" ? p.settings : {});
      return method === "configure"
        ? { ...base, method, settings, secrets }
        : { ...base, method, digest: r.digest, settings, secrets };
    }
    case "bind": {
      const dependencies = Object.fromEntries(
        p.requirements.flatMap((r, i) => {
          const selected = selections(
            form,
            "dep_" + i,
            r.optional && !r.multiple ? [...r.choices, ""] : r.choices,
          ).filter(Boolean);
          if ((!r.optional && !selected.length) || (!r.multiple && selected.length > 1)) throw new PluginError(422);
          return selected.length ? [[r.name, selected]] : [];
        }),
      );
      return { ...base, method, dependencies };
    }
    default:
      throw new PluginError(400);
  }
}

function report(value: unknown) {
  if (
    !isObject(value) ||
    typeof value.healthy !== "boolean" ||
    typeof value.dependenciesReady !== "boolean" ||
    !Number.isSafeInteger(value.latencyMs) ||
    typeof value.version !== "string"
  )
    throw new PluginError(503);
  return `<dl><dt>${gettext("Health")}</dt><dd>${value.healthy ? gettext("Healthy") : gettext("Unhealthy")}</dd>
    <dt>${gettext("Dependencies")}</dt><dd>${value.dependenciesReady ? gettext("Ready") : gettext("Unavailable")}</dd>
    <dt>${gettext("Response time")}</dt><dd>${formatNumber(Number(value.latencyMs))} ms</dd>
    <dt>${gettext("Version")}</dt><dd>${e(value.version)}</dd></dl>`;
}

export async function controlPanel(
  config: ConsoleConfig,
  fetcher: Fetch,
  request: Request,
  id: string,
  session: { accessToken: string; csrf: string },
  stepUp?: string,
  form?: FormData,
): Promise<Response> {
  if (!installationId(id)) return fail(404);
  const back = prefix + id;
  let operation = "";
  try {
    const client = operatorClient({ origin: config.coreOrigin, accessToken: session.accessToken, stepUp, fetcher });
    const items = await client.catalog();
    const p = items.find((i) => i.id === id);
    if (!p) return fail(404);
    const url = new URL(request.url);
    if (!form) return render(p, session.csrf, items, url);
    const command = submission(p, form);
    if (command.method !== "invoke" && command.method !== "diagnostics" && !stepUp) {
      return page(
        gettext("Verification required"),
        `<p>${gettext("Sign in again with MFA to change this installation.")}</p>
        <a href="/login?next=${back}">${gettext("Sign in again")}</a>`,
        403,
        { parent: { href: back, label: gettext("Overview") } },
      );
    }
    operation = command.operationId;
    const { result } = await client.execute(id, command);
    if (command.method !== "invoke" && command.method !== "diagnostics") return go(back);
    url.searchParams.set("tab", command.method === "invoke" ? "actions" : "diagnostics");
    const data =
      command.method === "invoke"
        ? results(p, p.actions.find((v) => v.name === command.action)!.outputSchema, result)
        : report(result);
    return render(
      p,
      session.csrf,
      items,
      url,
      `<section role="status"><h2>${gettext("Result")}</h2>${data}
      <small>${gettext("Operation ID")} · <code>${operation}</code></small></section>`,
    );
  } catch (error) {
    const status = error instanceof PluginError ? error.status : 503;
    const message =
      status === 409 || status === 412
        ? gettext("The installation changed. Reload before editing.")
        : status === 403 || status === 401
          ? gettext("Access or verification was denied.")
          : status === 400 || status === 422
            ? gettext("Check the fields and secret bindings.")
            : gettext("The operation could not be confirmed. Check its status before trying again.");
    return page(
      gettext("Plugin installation"),
      `<p role="alert">${message}</p>
      ${operation ? `<p>${gettext("Operation ID")} · <code>${operation}</code></p>` : ""}
      <a href="${back}">${gettext("Reload")}</a>`,
      status,
      { parent: { href: "/plugins", label: gettext("Back to plugins") } },
    );
  }
}
