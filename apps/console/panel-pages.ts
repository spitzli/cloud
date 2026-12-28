import { random, type ConsoleConfig, type Fetch } from "./auth.js";
import { context, locale, t } from "./i18n.js";
import { browserBridge, pluginPage } from "./plugin-view.js";
import type { UiPanelContribution } from "./plugin-registry.js";
import { escaping, fail, page } from "./view.js";
import { gettext } from "../operator/stripe-gettext.js";

type Scope = "account" | "operator";
const root = (scope: Scope) => scope === "operator" ? "/plugins" : "/account/plugins";
const title = (item: UiPanelContribution) => locale() === "de" ? item.translations?.de ?? item.title : item.title;
const route = (scope: Scope, item: UiPanelContribution) => root(scope) + "/ui/" + item.plugin + "/" + item.id;
const privateHeaders = {
  "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", Vary: "Cookie, Accept-Language",
};

export function panelDestination(scope: Scope, config: ConsoleConfig, path: string): boolean {
  if (scope === "account" && path === "/account/plugins") return true;
  return !!config.uiPlugins?.forSlot(scope === "operator" ? "operator_pages" : "account_pages")
    .some(entry => route(scope, entry) === path);
}

// Called inside withShell. An approval authorizes content, never the current visitor.
export async function panelPages(scope: Scope, config: ConsoleConfig, fetcher: Fetch,
  request: Request, session: { accessToken: string } | undefined, signIn: () => Response): Promise<Response | undefined> {
  const url = new URL(request.url);
  const base = root(scope);
  const path = url.pathname;
  const registry = config.uiPlugins;
  const items = registry?.forSlot(scope === "operator" ? "operator_pages" : "account_pages") ?? [];
  const discovery = path === base + "/pages.json";
  const index = scope === "account" && path === base;
  const opening = path.startsWith(base + "/ui/") && path.slice(base.length + 4).includes("/");
  const bridge = path === base + "/bridge.js";
  if (bridge && registry?.origin && items.length && request.method === "GET") {
    return new Response(browserBridge, { headers: { ...privateHeaders, "Content-Type": "text/javascript; charset=utf-8" } });
  }
  const account = scope === "account";
  const shell = context.getStore();
  if (!shell || shell.operator === account) throw new Error("Missing panel scope");
  const entries = session ? items.map(entry => ({
    plugin: entry.plugin, id: entry.id, title: title(entry), type: entry.type, release: entry.releaseDigest,
    path: route(scope, entry),
  })) : [];
  if (!discovery && !opening && !index) {
    // These are installation-wide labels only. Never fetch Core on unrelated pages.
    shell.panelLinks = entries;
    return;
  }
  if (request.method !== "GET") return fail(405, account);
  const isContext = opening && path.slice(base.length + 4).split("/").length === 3 && path.endsWith("/context");
  const item = opening ? items.find(entry => path === route(scope, entry) + (isContext ? "/context" : "")) : undefined;
  if (opening && (!item || (isContext && (item.type !== "page" ||
      request.headers.get("sec-fetch-site") !== "same-origin" || url.searchParams.size !== 1 ||
      url.searchParams.get("release") !== item.releaseDigest)))) return fail(404, account);
  if (!session) return discovery || isContext ? fail(401, account) : signIn();
  const requestId = random();
  let status = 503;
  try {
    const response = await fetcher(config.coreOrigin + (account ? "/v1/account/workspaces" : config.operatorIam ? "/v1/operator/me" : "/v1/operator/config"), {
      method: account ? "GET" : "HEAD", redirect: "error", signal: AbortSignal.timeout(6000),
      headers: { authorization: "Bearer " + session.accessToken, "x-request-id": requestId },
    });
    status = response.status;
    await response.body?.cancel();
  } catch { status = 503; }
  console.info(JSON.stringify({
    event: discovery || index ? "ui_plugin_catalog" : isContext ? "ui_plugin_context" : "ui_plugin_open",
    requestId, scope, plugin: item?.plugin, contribution: item?.id, release: item?.releaseDigest, coreStatus: status,
  }));
  if (status < 200 || status >= 300) {
    if (status === 401 && !discovery && !isContext) return signIn();
    const response = fail(status === 403 ? 404 : status === 401 ? 401 : 503, account);
    response.headers.set("X-Request-Id", requestId);
    return response;
  }
  shell.panelLinks = entries;
  const headers = { ...privateHeaders, "X-Request-Id": requestId };
  if (index) {
    const response = page(gettext("Plugin pages"), panelList() || `<section class="sz-empty">${gettext("No additional pages are enabled for this account.")}</section>`,
      200, { parent: { href: "/account", label: t("backToAccount") }, logout: true });
    response.headers.set("X-Request-Id", requestId);
    return response;
  }
  if (discovery) {
    const prefix = account ? "" : config.basePath ?? "";
    return Response.json({ scope, items: entries.map(entry => ({ ...entry, path: prefix + entry.path })),
      native: [...(shell.pluginNavigation?.() ?? []).map(([path, , label]) => ({ path: prefix + path, title: label })),
        { path: prefix + (account ? "/account/settings" : "/settings"), title: t("accountSettings") }] }, { headers });
  }
  if (!item) return;
  if (isContext) {
    return Response.json({ type: "spitzli.ui.context", version: 1, scope, locale: locale(),
      plugin: item.plugin, contribution: item.id }, { headers });
  }
  const parent = { href: base, label: t("backToPlugins") };
  const rendered = item.type === "link"
    ? page(title(item), `<section><p><code>${escaping(item.plugin)}</code></p>
      <a class="sz-button" href="${escaping(item.href)}" target="_blank" rel="noopener noreferrer">${gettext("Open external page")} ↗</a>
      <p class="notice">${escaping(new URL(item.href).hostname)}</p></section>`, 200, { parent })
    : pluginPage("", { ...item, title: title(item) }, path, config.origin, registry!.origin!, { parent, bridge: base + "/bridge.js" });
  rendered.headers.set("X-Request-Id", requestId);
  return rendered;
}

export function panelList(): string {
  const links = context.getStore()?.panelLinks ?? [];
  if (!links.length) return "";
  return `<section class="provider-list"><h2>${gettext("Plugin pages")}</h2>${links.map(entry =>
    `<a class="provider-row" href="${escaping(entry.path)}"><span class="provider-glyph" aria-hidden="true">↗</span>
      <span class="provider-copy"><strong>${escaping(entry.title)}</strong><small>${escaping(entry.plugin)}</small></span>
      <span class="provider-target">${gettext("Open page")} →</span></a>`).join("")}</section>`;
}
