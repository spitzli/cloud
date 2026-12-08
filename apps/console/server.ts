import { authorizationCode, clearCookie, loadConfig, now, openCookie, random, sameSecret, sealCookie, type ConsoleConfig, type Fetch } from "./auth.js";
import { escaping as e, page, stylesheet } from "./view.js";

const SESSION = "__Host-spitzli-session";
const LOGIN = "__Host-spitzli-login";
const GITHUB_LINK = "__Host-spitzli-github-link";
const ACCOUNT_LOGIN = "__Host-spitzli-account-login";
const ACCOUNT_SESSION = "__Host-spitzli-account-session";
const MAX_ID = 9223372036854775807n;
const PUBLIC_DOCS = "https://docs.spitzli.cloud/api-reference";
const PUBLIC_OPENAPI = "https://raw.githubusercontent.com/spitzli/docs/main/openapi/core.json";
const APP_PATH = /^\/projects\/([1-9][0-9]{0,18})\/apps\/([1-9][0-9]{0,18})(?:\/(github|github\/connect|github\/disconnect|builds\/([1-9][0-9]{0,18})))?$/;

const TOOLS_PATH = /^\/projects\/([1-9][0-9]{0,18})\/tools(?:\/([a-z][a-z0-9_]{0,63}(?:\.[a-z][a-z0-9_]{0,63}){0,8}\.v[1-9][0-9]{0,8}))?$/;

type Target = { project: string; app: string; action?: string; build?: string };
type Tools = { project: string; namespace?: string };
type Tool = { namespace: string; title: string; path: string };
type Session = { id: string; accessToken: string; expires: number };
type Login = { state: string; verifier: string; next: string; expires: number };
type GithubLink = { state: string; session: string; project: string; app: string; expires: number };
type AccountLogin = { state: string; verifier: string; register: boolean; expires: number };
type AccountSession = { accessToken: string; expires: number };

function id(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= MAX_ID;
}

function targetOf(path: string): Target | undefined {
  const match = APP_PATH.exec(path);
  if (!match || !id(match[1]) || !id(match[2]) || (match[4] && !id(match[4]))) return;
  return { project: match[1], app: match[2], action: match[3], build: match[4] };
}

function appPath(target: Target): string {
  return `/projects/${target.project}/apps/${target.app}`;
}

function coreAppPath(target: Target): string {
  return `/v1${appPath(target)}`;
}

function toolsOf(path: string): Tools | undefined {
  const match = TOOLS_PATH.exec(path);
  if (!match || !id(match[1])) return;
  return { project: match[1], namespace: match[2] };
}

function displayPath(path: string): boolean {
  const target = targetOf(path);
  return Boolean(target && (!target.action || target.action === "github" || target.build)) || Boolean(toolsOf(path));
}

function go(location: string, ...cookies: string[]): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

function signIn(next: string): Response {
  return go(`/login?next=${encodeURIComponent(next)}`);
}

function fail(status: number): Response {
  const copy: Record<number, [string, string]> = {
    400: ["Anfrage ungültig", "Öffne die App und starte den Vorgang erneut."],
    401: ["Anmeldung erforderlich", "Öffne die App und melde dich erneut an."],
    403: ["Zugriff verweigert", "Dein Konto hat für diesen Vorgang keine Berechtigung."],
    404: ["Seite nicht gefunden", "Prüfe den Link zur App."],
    405: ["Aktion nicht unterstützt", "Öffne die App und verwende die Aktionen auf der Seite."],
    503: ["Dienst nicht verfügbar", "Der Vorgang kann gerade nicht abgeschlossen werden."],
  };
  const [title, body] = copy[status] ?? ["Dienst nicht verfügbar", "Der Vorgang kann gerade nicht abgeschlossen werden."];
  return page(title, `<section><p>${body}</p><a href="/">Eine App öffnen</a></section>`, status in copy ? status : 503);
}

function appView(name: string, target: Target): Response {
  return page(name, `<section><dl><dt>Projekt</dt><dd><code>${e(target.project)}</code></dd><dt>App</dt><dd><code>${e(target.app)}</code></dd></dl><nav><a href="${appPath(target)}/github">GitHub-Verbindung</a><a href="/projects/${target.project}/tools">Projekt-Tools</a><form method="post" action="/logout"><button type="submit">Abmelden</button></form></nav></section>`);
}

function toolsView(project: string, tools: Tool[]): Response {
  const list = tools.length === 0
    ? "<p>Für dieses Projekt sind keine Tools für dein Konto freigegeben.</p>"
    : `<ul>${tools.map(tool => `<li><a href="/projects/${project}/tools/${e(tool.namespace)}">${e(tool.title)}</a></li>`).join("")}</ul>`;
  return page("Projekt-Tools", `<section><dl><dt>Projekt</dt><dd><code>${e(project)}</code></dd></dl>${list}</section>`);
}

function toolView(project: string, tool: Tool, result?: Record<string, unknown>): Response {
  const rows = result ? `<dl>${Object.entries(result).map(([key, value]) =>
    `<dt>${e(key)}</dt><dd><code>${e(typeof value === "string" ? value : JSON.stringify(value))}</code></dd>`).join("")}</dl>` : "";
  return page(tool.title, `<a href="/projects/${project}/tools">Zu den Projekt-Tools</a><section><dl><dt>Projekt</dt><dd><code>${e(project)}</code></dd><dt>Erweiterung</dt><dd><code>${e(tool.namespace)}</code></dd></dl>${rows}<form method="post" action="/projects/${project}/tools/${e(tool.namespace)}"><button type="submit">${result ? "Erneut abfragen" : "Abfragen"}</button></form></section>`);
}

function githubView(target: Target, link: { linked: boolean; repositoryId: string }): Response {
  const path = appPath(target);
  const action = link.linked ? "disconnect" : "connect";
  return page("GitHub-Verbindung", `<a href="${path}">Zur App</a><section><dl><dt>GitHub-Repository</dt><dd><code>${e(link.repositoryId)}</code></dd><dt>Status</dt><dd>${link.linked ? "Zugriff verifiziert" : "Zugriff noch nicht verifiziert"}</dd></dl><p class="notice">Die Verifizierung bestätigt den Zugriff auf das für diese App konfigurierte Repository.</p><form method="post" action="${path}/github/${action}"><button type="submit">${link.linked ? "Verifizierung entfernen" : "Mit GitHub verifizieren"}</button></form></section>`);
}

type BuildInfo = {
  state: string;
  commit: string;
  image?: string;
  failure?: { code: string };
  operation?: { value: string };
};

function buildView(target: Target, build: BuildInfo): Response {
  const states: Record<string, string> = {
    BUILD_STATE_QUEUED: "In der Warteschlange",
    BUILD_STATE_RUNNING: "Läuft",
    BUILD_STATE_DEPLOYMENT_QUEUED: "Image gebaut, Rollout eingeplant",
    BUILD_STATE_FAILED: "Fehlgeschlagen",
  };
  const details = [
    ["Status", states[build.state] ?? build.state],
    ["Commit", build.commit],
    ["Image", build.image],
    ["Rollout-Vorgang", build.operation?.value],
    ["Fehler", build.failure?.code],
  ].filter((row): row is [string, string] => typeof row[1] === "string");
  return page("Build", `<a href="${appPath(target)}">Zur App</a><section><dl>${details.map(([label, value]) => `<dt>${label}</dt><dd><code>${e(value)}</code></dd>`).join("")}</dl></section>`);
}

export function createConsole(config: ConsoleConfig, fetcher: Fetch = fetch) {
  const signInCallback = `${config.origin}/api/auth/callback`;
  const productFlow = authorizationCode(config, fetcher, signInCallback);
  const accountFlow = config.accounts
    ? authorizationCode({ issuer: config.issuer, ...config.accounts }, fetcher, `${config.origin}/api/account/callback`)
    : undefined;
  function core(session: AccountSession, path: string, method = "GET", data?: object): Promise<Response> {
    const headers = new Headers({ Authorization: `Bearer ${session.accessToken}`, Accept: "application/json" });
    if (data) headers.set("Content-Type", "application/json");
    return fetcher(`${config.coreOrigin}${path}`, {
      redirect: "error", signal: AbortSignal.timeout(9000), method, headers,
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  }

  // Core reauthorizes the grant, provider and approved revision on every listing.
  async function listTools(session: Session, project: string): Promise<Tool[] | number> {
    const response = await core(session, `/v1/projects/${project}/extensions`);
    if (!response.ok) return response.status;
    const data = await response.json() as { items?: Partial<Tool>[] };
    return (data.items ?? []).filter((tool): tool is Tool =>
      typeof tool.namespace === "string" && typeof tool.title === "string" && typeof tool.path === "string" &&
      tool.path.startsWith(`/v1/projects/${project}/extensions/${tool.namespace}/`));
  }

  async function tools(request: Request, session: Session, path: string, target: Tools): Promise<Response> {
    const listed = await listTools(session, target.project);
    if (typeof listed === "number") return listed === 401 ? signIn(path) : fail(listed);
    if (!target.namespace) return request.method === "GET" ? toolsView(target.project, listed) : fail(405);
    const tool = listed.find(item => item.namespace === target.namespace);
    if (!tool) return fail(404);
    if (request.method === "GET") return toolView(target.project, tool);
    const response = await core(session, tool.path);
    if (!response.ok) return response.status === 401 ? signIn(path) : fail(response.status);
    return toolView(target.project, tool, await response.json() as Record<string, unknown>);
  }

  async function beginLogin(url: URL): Promise<Response> {
    const next = url.searchParams.get("next") ?? "";
    if (!displayPath(next)) return fail(400);
    const { destination, state, verifier } = await productFlow.begin();
    return go(destination, sealCookie(config, LOGIN, { state, verifier, next }, now() + 600));
  }

  async function finishLogin(request: Request, url: URL): Promise<Response> {
    const login = openCookie<Login>(config, request, LOGIN);
    const code = url.searchParams.get("code") ?? "";
    const state = url.searchParams.get("state") ?? "";
    if (!login || !code || code.length > 1024 || !sameSecret(login.state, state)) return fail(400);
    const target = targetOf(login.next);
    const toolTarget = toolsOf(login.next);
    if ((!target && !toolTarget) || !displayPath(login.next)) return fail(400);
    const token = await productFlow.exchange(code, login.verifier);
    if (!token) return fail(401);
    const session = { id: random(), ...token };
    const allowed = await core(session, target ? coreAppPath(target) : `/v1/projects/${toolTarget?.project}/extensions`);
    if (!allowed.ok) return fail(allowed.status);
    return go(login.next, clearCookie(LOGIN), clearCookie(GITHUB_LINK), sealCookie(config, SESSION, session, session.expires));
  }

  async function beginAccount(register: boolean): Promise<Response> {
    if (!config.accounts || !accountFlow) return fail(404);
    const scope = register
      ? `${config.accounts.scopes} urn:zitadel:iam:org:id:${config.accounts.registrationOrganization}`
      : config.accounts.scopes;
    const login = await accountFlow.begin(scope, register ? "create" : undefined);
    return go(login.destination, sealCookie(config, ACCOUNT_LOGIN, {
      state: login.state, verifier: login.verifier, register,
    }, now() + 600));
  }

  async function finishAccount(request: Request, url: URL): Promise<Response> {
    if (!accountFlow) return fail(404);
    const login = openCookie<AccountLogin>(config, request, ACCOUNT_LOGIN);
    const code = url.searchParams.get("code") ?? "";
    const state = url.searchParams.get("state") ?? "";
    if (!login || !code || code.length > 1024 || !sameSecret(login.state, state)) return fail(400);
    const token = await accountFlow.exchange(code, login.verifier);
    if (!token) return fail(401);
    const assured = await core(token, login.register ? "/v1/account/register" : "/v1/account/personal-workspace", "POST");
    if (!assured.ok) {
      const response = assured.status === 403
        ? page("Konto noch nicht freigegeben", '<section><p>Bestätige deine E-Mail-Adresse und melde dich erneut an.</p><a href="/account/sign-in">Anmelden</a></section>', 403)
        : fail(assured.status);
      response.headers.append("Set-Cookie", clearCookie(ACCOUNT_LOGIN));
      return response;
    }
    return go("/account", clearCookie(ACCOUNT_LOGIN), sealCookie(config, ACCOUNT_SESSION, token, token.expires));
  }

  async function accountOverview(request: Request): Promise<Response> {
    if (!accountFlow) return fail(404);
    const session = openCookie<AccountSession>(config, request, ACCOUNT_SESSION);
    if (!session) return go("/account/sign-in");
    const response = await core(session, "/v1/account/workspaces");
    if (response.status === 401) return go("/account/sign-in", clearCookie(ACCOUNT_SESSION));
    if (!response.ok) return fail(response.status);
    const data = await response.json() as { items?: { id?: string; personal?: boolean }[] };
    const visible = (data.items ?? []).filter(item => id(item.id));
    return page("Deine Workspaces", `<section><ul>${visible.map(item => `<li>${item.personal ? "Persönlicher Workspace" : "Workspace"} <code>${e(item.id ?? "")}</code></li>`).join("")}</ul><form method="post" action="/logout"><button type="submit">Abmelden</button></form></section>`);
  }

  async function beginGithub(session: Session, target: Target): Promise<Response> {
    const response = await core(session, `${coreAppPath(target)}/github-connection/authorize`, "POST", { session: session.id });
    if (!response.ok) return response.status === 401 ? signIn(`${appPath(target)}/github`) : fail(response.status);
    const result = await response.json() as { authorizationUrl: string };
    const destination = new URL(result.authorizationUrl);
    const state = destination.searchParams.get("state");
    if (destination.origin !== "https://github.com" || destination.pathname !== "/login/oauth/authorize" ||
        !state || !/^[A-Za-z0-9_-]{43}$/.test(state)) return fail(503);
    return go(destination.href, sealCookie(config, GITHUB_LINK, {
      state, session: session.id, project: target.project, app: target.app,
    }, now() + 600));
  }

  async function finishGithub(request: Request, url: URL, session: Session | undefined): Promise<Response> {
    const link = openCookie<GithubLink>(config, request, GITHUB_LINK);
    const code = url.searchParams.get("code") ?? "";
    const state = url.searchParams.get("state") ?? "";
    if (!link || !session || !sameSecret(link.session, session.id) || !sameSecret(link.state, state)) return fail(400);
    const target = { project: link.project, app: link.app };
    if (!id(target.project) || !id(target.app)) return fail(400);
    const linkPath = `${appPath(target)}/github`;
    if (!code && url.searchParams.get("error")) return go(`${linkPath}?result=cancelled`, clearCookie(GITHUB_LINK));
    if (!code || code.length > 256) return fail(400);
    const response = await core(session, `${coreAppPath(target)}/github-connection/complete`, "POST", {
      session: session.id, code, state,
    });
    if (!response.ok) {
      return go(`${linkPath}?result=${response.status === 403 ? "denied" : "failed"}`, clearCookie(GITHUB_LINK));
    }
    return go(linkPath, clearCookie(GITHUB_LINK));
  }

  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      const session = openCookie<Session>(config, request, SESSION);
      if (request.method === "POST" && path === "/logout") {
        if (request.headers.get("origin") !== config.origin) return fail(403);
        return go("/", clearCookie(SESSION), clearCookie(LOGIN), clearCookie(GITHUB_LINK),
          clearCookie(ACCOUNT_LOGIN), clearCookie(ACCOUNT_SESSION));
      }
      if (request.method === "GET") {
        if (path === "/docs") return Response.redirect(PUBLIC_DOCS, 308);
        if (path === "/docs/openapi.json") return Response.redirect(PUBLIC_OPENAPI, 308);
        if (path === "/console.css") return new Response(stylesheet, { headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "public, max-age=300" } });
        if (path === "/") {
          const account = accountFlow ? '<a href="/register">Konto erstellen</a><a href="/account">Mein Konto</a>' : "";
          return page("App öffnen", `<nav>${account}<a href="${PUBLIC_DOCS}">API-Referenz</a></nav><section><form action="/open"><label for="project">Projekt-ID</label><input id="project" name="project" inputmode="numeric" pattern="[1-9][0-9]{0,18}" required><label for="app">App-ID</label><input id="app" name="app" inputmode="numeric" pattern="[1-9][0-9]{0,18}" required><button type="submit">App öffnen</button></form></section>`);
        }
        if (path === "/open") {
          const project = url.searchParams.get("project"), app = url.searchParams.get("app");
          return id(project) && id(app) ? go(appPath({ project, app })) : fail(400);
        }
        if (path === "/login") return await beginLogin(url);
        if (path === "/api/auth/callback") return await finishLogin(request, url);
        if (path === "/register" || path === "/account/sign-in") return await beginAccount(path === "/register");
        if (path === "/api/account/callback") return await finishAccount(request, url);
        if (path === "/account") return await accountOverview(request);
        if (path === "/api/github/callback") return await finishGithub(request, url, session);
      }
      const toolTarget = toolsOf(path);
      if (toolTarget) {
        if (request.method !== "GET" && request.method !== "POST") return fail(405);
        if (request.method === "POST" && request.headers.get("origin") !== config.origin) return fail(403);
        if (!session) return signIn(request.method === "GET" ? path : `/projects/${toolTarget.project}/tools`);
        return await tools(request, session, path, toolTarget);
      }
      const target = targetOf(path);
      if (!target) return fail(404);
      if (request.method === "POST") {
        if (request.headers.get("origin") !== config.origin) return fail(403);
        if (!session) return signIn(`${appPath(target)}/github`);
        if (target.action === "github/connect") return await beginGithub(session, target);
        if (target.action === "github/disconnect") {
          const response = await core(session, `${coreAppPath(target)}/github-connection`, "DELETE");
          return response.ok ? go(`${appPath(target)}/github`, clearCookie(GITHUB_LINK)) : fail(response.status);
        }
        return fail(405);
      }
      if (request.method !== "GET" || !displayPath(path)) return fail(405);
      if (!session) return signIn(path);
      if (target.action === "github") {
        const response = await core(session, `${coreAppPath(target)}/github-connection`);
        if (!response.ok) return response.status === 401 ? signIn(path) : fail(response.status);
        const result = url.searchParams.get("result");
        if (result === "denied" || result === "failed") {
          return page("Verifizierung fehlgeschlagen", `<section><p>${result === "denied" ? "GitHub hat den benötigten Repository-Zugriff nicht bestätigt." : "Die Verifizierung konnte nicht abgeschlossen werden."}</p><a href="${path}">Zur GitHub-Verbindung</a></section>`, result === "denied" ? 403 : 503);
        }
        return githubView(target, await response.json() as { linked: boolean; repositoryId: string });
      }
      if (target.build) {
        const response = await core(session, `${coreAppPath(target)}/builds/${target.build}`);
        if (!response.ok) return response.status === 401 ? signIn(path) : fail(response.status);
        return buildView(target, await response.json() as BuildInfo);
      }
      const response = await core(session, coreAppPath(target));
      if (!response.ok) return response.status === 401 ? signIn(path) : fail(response.status);
      const app = await response.json() as { name?: string };
      return appView(app.name || "App", target);
    } catch {
      return fail(503);
    }
  };
}

if (import.meta.main) {
  const file = Bun.argv[2];
  if (!file) throw new Error("Usage: bun apps/console/server.ts PATH_TO_CONFIG_JSON");
  const config = loadConfig(file);
  Bun.serve({ hostname: config.bind, port: config.port, maxRequestBodySize: 4096, fetch: createConsole(config) });
}
