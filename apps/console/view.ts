import { preferences } from "./preferences.js";
import { context, locale, requestLocale, t, type MessageKey, type Shell } from "./i18n.js";
import { dialogScript } from "./dialogs.js";
import { designStyles } from "./design.js" with { type: "macro" };
import { faviconAssets, brandStyles, parseBranding } from "./branding.js";

export function escaping(value: string | number): string {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char] ?? char);
}

// Keep the button outside the label so tapping help never toggles a control.
export function help(subject: string, description: string): string {
  const id = "help-" + crypto.randomUUID();
  return `<span class="help"><button type="button" aria-describedby="${id}"><span class="help-name">${escaping(t("helpFor", { subject }))}</span><span aria-hidden="true">i</span></button><span id="${id}" role="tooltip" popover="manual">${escaping(description)}</span></span>`;
}

export function helpHeading(title: string, description: string): string {
  return `<div class="help-heading"><h2>${escaping(title)}</h2>${help(title, description)}</div>`;
}

export function helpLabel(id: string, label: string, description: string): string {
  return `<div class="help-label"><label for="${escaping(id)}">${escaping(label)}</label>${help(label, description)}</div>`;
}

export function id(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

export function go(location: string, ...cookies: string[]): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

export function fail(status: number, account = false): Response {
  const copy: Record<number, [string, string]> = {
    400: [t("invalidRequest"), account ? t("invalidAccountInput") : t("invalidAppInput")],
    401: [t("signInRequired"), account ? t("accountSignInRequired") : t("appSignInRequired")],
    403: [t("accessDenied"), t("permissionDenied")],
    404: [t("pageNotFound"), account ? t("checkInvitationLink") : t("checkAppLink")],
    405: [t("actionNotSupported"), t("usePageActions")],
    409: [t("changeUnavailable"), t("reloadRolesAndResources")],
    503: [t("serviceUnavailable"), t("serviceUnavailableMessage")],
  };
  const [title, body] = copy[status] ?? copy[503]!;
  const parent = account ? { href: "/account", label: t("backToAccount") } : { href: "/", label: t("openAnApp") };
  return page(title, `<section class="sz-empty">${icon("warning-dot")}<p>${body}</p></section>`, status in copy ? status : 503, { parent });
}

const styles = designStyles();

// Keep the active route and deployment scoped to this request, including
// nested error views and concurrent Console/operator handlers.
export function withShell(settings: Omit<Shell, "path" | "icons" | "locale" | "theme">, handle: (request: Request) => Promise<Response>) {
  const branding = parseBranding(settings.branding);
  const css = styles + brandStyles(branding);
  const icons = faviconAssets(branding);
  return (request: Request) => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" || request.method === "HEAD") {
      const icon = icons.response(request, path);
      if (icon) return Promise.resolve(icon);
      if (path === "/console.css") {
        return Promise.resolve(new Response(request.method === "HEAD" ? null : css, {
          headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "private, no-cache" },
        }));
      }
    }
    return context.run({ ...settings, branding, path, icons: icons.links, theme: preferences(request, branding).theme, locale: requestLocale(request.headers, branding?.defaultLocale) }, handle, request);
  };
}

function icon(name: string) {
  return `<span aria-hidden="true" class="sz-icon" data-icon="${name}"></span>`;
}

type NavItem = [href: string, icon: string, label: string];

function customerLinks(path: string, accounts: boolean, branded: boolean): NavItem[] {
  const links: NavItem[] = accounts ? [["/account", "profile", t("myAccount")]] : [];
  // Only derive links from canonical resource IDs. Permission-dependent
  // actions stay with the data returned for that account or resource.
  const scope = path.match(/^\/account\/(organizations|workspaces|projects)\/([0-9]+)(?:\/|$)/);
  if (scope && id(scope[2])) {
    const base = `/account/${scope[1]}/${scope[2]}`;
    if (scope[1] === "organizations") {
      links.push([base, "members", t("organization")], [base + "/instances", "app", t("instances")]);
    } else if (scope[1] === "workspaces") {
      links.push([base, "workspaces", "Workspace"]);
    } else if (path === base + "/iam") {
      links.push([path, "security", t("projectIAM")]);
    }
  }
  const project = path.match(/^\/projects\/([0-9]+)\/(tools|apps)(?:\/([0-9]+))?/);
  if (project && id(project[1])) {
    const base = "/projects/" + project[1];
    if (project[2] === "apps" && id(project[3])) links.push([base + "/apps/" + project[3], "app", "App"]);
    links.push([base + "/tools", "integrations", t("projectTools")]);
  }
  if (!branded || !accounts) links.push(["/", "app", t("openApp")], ["/docs", "docs", t("apiReference")]);
  return links;
}

export function confirmation(label: string, message: string, form: string) {
  return `<details data-confirm><summary>${escaping(label)}</summary><p class="sz-dialog-warning">${escaping(message)}</p>${form}</details>`;
}

export type OfferingField = { id: string; label?: string };

export function fieldLabel(id: string, label?: string) {
  return label?.trim() ? escaping(label) : `<code>${escaping(id)}</code>`;
}

export function fieldLabels(spec: { fields?: OfferingField[]; generated?: OfferingField[] }) {
  const names = new Map([...(spec.fields ?? []), ...(spec.generated ?? [])].map(field => [field.id, field.label]));
  return (id: string) => fieldLabel(id, names.get(id));
}

export function singleLine(value: string) {
  return `<span class="single-line" title="${escaping(value)}">${escaping(value)}</span>`;
}

type Parent = { href: string; label: string };

type PageOptions = {
  styleNonce?: string; frameOrigin?: string; projectTool?: true; copy?: true; refresh?: number;
  parent?: Parent; action?: Parent; primary?: true; logout?: true | { csrf: string };
};

function shell(content: string, error: boolean, { parent, logout }: PageOptions) {
  const { path = "", operator, accounts, updates, branding } = context.getStore() ?? {};
  const name = branding?.productName ?? "Spitzli Cloud";
  const suffix = branding?.accentSuffix ?? "";
  const wordmark = !branding || branding.logo
    ? `<span class="brand-logo" role="img" aria-label="${escaping(name)}"></span>`
    : escaping(name.slice(0, name.length - suffix.length)) + `<span>${escaping(suffix)}</span>`;
  const home = operator ? "/setup" : accounts ? "/account" : "/";
  const brand = `<a class="brand" href="${home}">${wordmark}</a>`;
  const skip = `<a class="skip" href="#content">${t("skipToContent")}</a>`;
  if (path === "/" && !error) {
    return `${skip}<div class="entry${branding ? " custom" : ""}"><header>${brand}${branding ? "" : `<div class="hub"></div><p>${t("onePlatform")}<br><span>${t("yourCloud")}</span></p>`}</header>
      <main id="content"><div>${content}</div></main></div>`;
  }
  const links: NavItem[] = operator ? [
    ["/setup", "settings", "Installation"], ["/customers", "members", t("customers")], ["/offerings", "projects", t("offerings")],
    ["/instances", "app", t("instances")], ["/identity", "security", t("identity")], ["/plugins", "integrations", "Plugins"],
  ] : customerLinks(path, !!accounts, !!branding);
  if (operator && updates) links.push(["/updates", "usage", "Updates"]);
  if (operator) links.push(["/docs", "docs", t("operatorAPI")]);
  links.push([operator ? "/settings" : "/account/settings", "profile", t("accountSettings")]);
  const nav = links.map(([href, glyph, label]) => {
    const section = href !== "/account" && path.startsWith(href + "/") &&
      !links.some(([other]) => other.length > href.length && (path === other || path.startsWith(other + "/")));
    const current = path === href ? ' aria-current="page"' : section ? ' aria-current="location"' : "";
    return `<a class="sz-nav-item" href="${href}"${current}>${icon(glyph)}${label}</a>`;
  }).join("");
  const area = parent
    ? `<a class="area back" href="${escaping(parent.href)}">${icon("chevron-row")}${escaping(parent.label)}</a>`
    : `<a class="area" href="${home}">${icon(operator ? "settings" : "profile")}${operator ? t("operations") : t("console")}</a>`;
  const signOut = logout ? `<form method="post" action="/logout">${logout === true ? "" :
    `<input type="hidden" name="csrf" value="${escaping(logout.csrf)}">`}<button type="submit" class="secondary">${t("signOut")}</button></form>` : "";
  return `${skip}<div class="shell"><div class="rail">
    <div class="rail-content">${brand}<nav class="sidebar" aria-label="${t("mainNavigation")}">${nav}</nav></div>
    </div><header>${area}${signOut}</header>
    <main id="content"${error ? ' class="error"' : ""}>${content}</main></div>`;
}

// Cells are HTML fragments escaped by their view, just like page content.
// Keep table roles when mobile CSS lays out each row vertically.
export function resourceTable(columns: string[], rows: string[][], caption?: string) {
  const headers = columns.map(label => `<th role="columnheader" scope="col">${escaping(label)}</th>`).join("");
  const body = rows.map(row => `<tr role="row">${row.map((cell, index) =>
    `<td role="cell"><span aria-hidden="true" class="mobile-label">${escaping(columns[index]!)}</span><div>${cell}</div></td>`
  ).join("")}</tr>`).join("");
  return `<div class="table-scroll"><table role="table" class="responsive">${caption ? `<caption>${escaping(caption)}</caption>` : ""}
    <thead role="rowgroup"><tr role="row">${headers}</tr></thead><tbody role="rowgroup">${body}</tbody></table></div>`;
}

export function empty(message: string, search = false) {
  return `<div class="sz-empty">${context.getStore()?.branding ? icon(search ? "search" : "projects") :
    `<div class="sz-illustration"${search ? ' data-empty="search"' : ""}></div>`}<h2>${escaping(message)}</h2></div>`;
}

// Both panels display the same secret and database viewer event codes.
const eventLabels: Record<string, MessageKey> = {
  write: "set", generate: "generated", reveal: "revealed", regenerate: "regenerated",
  grant_no_mfa: "deniedRecentMFARequired", grant_not_approved: "deniedApprovalRequired",
  grant_blocked: "deniedBlocked", ticket_expired: "deniedAccessExpired",
  grant_invalid_reason: "deniedInvalidReason", grant_disabled: "deniedViewerDisabled",
  approve: "operatorAccessAllowed", withdraw: "operatorAccessWithdrawn", grant: "accessGranted",
  revoke: "accessRevoked", unblock: "blockLifted", open: "opened",
};

export function eventLabel(action: string) {
  return Object.hasOwn(eventLabels, action) ? t(eventLabels[action]!) : action;
}

/** Lifecycle badge shared by the Console and the operator panel. */
export function instanceStates(): Record<string, string> {
  return {
    pending: t("pending"), provisioning: t("provisioning"), ready: t("ready"), reconciling: t("updating"),
    deleting: t("deleting"), deleted: t("deleted"), paused: t("paused"),
  };
}

export function stateBadge(state: string): string {
  const tone = state === "ready" ? "live" : transitional(state) && state !== "deleting" ? "building" : "failed";
  return `<span class="sz-badge" data-status="${tone}" data-state="${escaping(state)}">${escaping(instanceStates()[state] ?? state)}</span>`;
}

/** States the runner is still working on; their pages reload themselves. */
export function transitional(state: string): boolean {
  return state === "pending" || state === "provisioning" || state === "reconciling" || state === "deleting";
}

// Keep both enhancements on the existing edge-approved script path.
export const copyScript = dialogScript + `for(const b of document.querySelectorAll("[data-copy]"))b.addEventListener("click",async()=>{const i=document.getElementById(b.dataset.copy);try{await navigator.clipboard.writeText(i.value);b.textContent=document.documentElement.lang==="en"?"Copied":"Kopiert"}catch{i.select()}});
const toggle = document.querySelector("[data-refresh]");
if (toggle) {
  let timer;
  function setPolling(enabled) {
    clearTimeout(timer);
    timer = enabled ? setTimeout(() => location.reload(), Number(toggle.dataset.refresh) * 1000) : undefined;
    const status = document.querySelector("[data-refresh-status]");
    if (status) status.hidden = !enabled;
    toggle.textContent = document.documentElement.lang === "en"
      ? enabled ? "Pause refresh" : "Resume refresh"
      : enabled ? "Aktualisierung pausieren" : "Aktualisierung fortsetzen";
  }
  toggle.hidden = false;
  toggle.addEventListener("click", () => setPolling(!timer));
  document.addEventListener("focusin", event => {
    if (event.target !== toggle) setPolling(false);
  });
  document.addEventListener("input", () => setPolling(false));
  setPolling(true);
}`;

export function page(title: string, html: string, status = 200,
  options: PageOptions = {}): Response {
  const dialogs = !!options.action || !!options.primary || html.includes("<details") || html.includes("data-drawer");
  const toolScript = options.frameOrigin ? '<script src="/plugin-bridge.js" defer></script>'
    : options.projectTool ? '<script src="/project-tool.js" defer></script>'
    : "";
  const script = toolScript + (toolScript || dialogs || html.includes('class="help"') || options.copy || options.refresh
    ? '<script src="/copy.js" defer></script>' : "");
  const refresh = options.refresh
    ? `<button hidden type="button" class="secondary" data-refresh="${options.refresh}"></button>` : "";
  const action = options.action
    ? `<a class="sz-button" data-drawer-link data-variant="primary" href="${escaping(options.action.href)}">${icon("plus")}${escaping(options.action.label)}</a>` : "";
  const heading = `<h1>${escaping(title)}</h1>`;
  const header = refresh || action || options.primary
    ? `<div class="page-heading">${heading}<div class="page-actions">${refresh}${action}</div></div>` : heading;
  const policy = (script ? "; script-src 'self'; connect-src 'self'" : "")
    + (options.frameOrigin ? `; frame-src ${options.frameOrigin}` : "");
  const selected = context.getStore()?.theme ?? "system";
  const theme = selected === "system" ? "" : ` data-spitzli-theme="${selected}"`;
  return new Response(`<!doctype html><html lang="${locale()}"${theme}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escaping(title)} · ${escaping(context.getStore()?.branding?.productName ?? "Spitzli Cloud")}</title>${context.getStore()?.icons ?? ""}<link rel="stylesheet" href="/console.css">${script}</head><body>${shell(header + html, status >= 400, options)}</body></html>`, {
    status,
    headers: {
      Vary: "Cookie, Accept-Language",
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; style-src 'self'${options.styleNonce ? ` 'nonce-${options.styleNonce}'` : ""}; font-src data:; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'${policy}`,
      "Referrer-Policy": status < 400 ? "same-origin" : "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
