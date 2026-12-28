import { passkeyScript } from "./self-service.js";
import { accountNavigation, updateSecurity } from "./account-panels.js";
import { panelDestination, panelPages } from "./panel-pages.js";
import { gettext } from "../operator/stripe-gettext.js";
import { preferenceCookies } from "./preferences.js";
import { settingsPage } from "./settings.js";
import { context, t } from "./i18n.js";
import { Code, ConnectError, connectClient } from "@spitzli/cloud";
import { BuildState, BuildStateSchema, FailureCodeSchema, type AppBuild } from "@spitzli/cloud/proto";
import { accountRegistration, authorizationCode, clearCookie, loadConfig, now, openCookie, random, sameSecret, sealCookie, type ConsoleConfig, type Fetch } from "./auth.js";
import { browserBridge, pluginTarget, pluginPage, contributionLinks } from "./plugin-view.js";
import { declaredTool, declaredValues, projectToolScript, releaseDigest, toolView, type Tool } from "./plugin-tool.js";
import { accountManagement } from "./account-management.js";
import { clientIpForwarding } from "./client-ip.js";
import { copyScript, escaping as e, fail, go, id, page, withShell } from "./view.js";

const SESSION = "__Host-spitzli-session";
const LOGIN = "__Host-spitzli-login";
const GITHUB_LINK = "__Host-spitzli-github-link";
const PROFILE_SESSION = "__Host-spitzli-personal-settings";
const ACCOUNT_LOGIN = "__Host-spitzli-account-login";
const ACCOUNT_SESSION = "__Host-spitzli-account-session";
const PUBLIC_DOCS = "https://docs.spitzli.cloud/api-reference";
const PUBLIC_OPENAPI = "https://raw.githubusercontent.com/spitzli/docs/main/openapi/core.json";
const APP_PATH = /^\/projects\/([1-9][0-9]{0,18})\/apps\/([1-9][0-9]{0,18})(?:\/(github|github\/connect|github\/disconnect|builds\/([1-9][0-9]{0,18})))?$/;

const TOOLS_PATH = /^\/projects\/([1-9][0-9]{0,18})\/tools(?:\/([a-z][a-z0-9_]{0,63}(?:\.[a-z][a-z0-9_]{0,63}){0,8}\.v[1-9][0-9]{0,8}))?$/;

type Target = { project: string; app: string; action?: string; build?: string };
type Tools = { project: string; namespace?: string };
type Session = { id: string; accessToken: string; expires: number };
type Login = { state: string; verifier: string; next: string; expires: number };
type GithubLink = { state: string; session: string; project: string; app: string; expires: number };
type AccountLogin = { next?: string; settings?: boolean; state: string; verifier: string; register: boolean; expires: number };
type AccountSession = { accessToken: string; expires: number };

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
  return Boolean(target && (!target.action || target.action === "github" || target.build))
    || Boolean(toolsOf(path)) || Boolean(pluginTarget(path)?.context === false);
}

function signIn(next: string): Response {
  return go(`/login?next=${encodeURIComponent(next)}`);
}

function appView(name: string, target: Target): Response {
  return page(name, `<section><dl><dt>${t("project")}</dt><dd><code>${e(target.project)}</code></dd><dt>App</dt><dd><code>${e(target.app)}</code></dd></dl><nav><a href="${appPath(target)}/github">${t("githubConnection")}</a><a href="/projects/${target.project}/tools">${t("projectTools")}</a></nav></section>`, 200, { logout: true });
}

function toolsView(project: string, tools: Tool[], contributions: string): Response {
  const list = tools.length === 0 && !contributions
    ? `<p>${t("noProjectTools")}</p>`
    : `<ul>${tools.map(tool => `<li><a href="/projects/${project}/tools/${e(tool.namespace)}">${e(tool.title)}</a></li>`).join("")}${contributions}</ul>`;
  return page(t("projectTools"), `<section><dl><dt>${t("project")}</dt><dd><code>${e(project)}</code></dd></dl>${list}</section>`);
}

function githubView(target: Target, link: { linked: boolean; repositoryId: string }): Response {
  const path = appPath(target);
  const action = link.linked ? "disconnect" : "connect";
  return page(t("githubConnection"), `<section><dl><dt>${t("githubRepository")}</dt><dd><code>${e(link.repositoryId)}</code></dd><dt>Status</dt><dd>${link.linked ? t("accessVerified") : t("accessNotYetVerified")}</dd></dl><p class="notice">${t("verificationDescription")}</p><form method="post" action="${path}/github/${action}"><button type="submit">${link.linked ? t("removeVerification") : t("verifyWithGitHub")}</button></form></section>`, 200, { parent: { href: path, label: t("backToApp") } });
}

function buildView(target: Target, build: AppBuild): Response {
  const states: Partial<Record<BuildState, string>> = {
    [BuildState.QUEUED]: t("queued"),
    [BuildState.RUNNING]: t("running"),
    [BuildState.DEPLOYMENT_QUEUED]: t("imageBuiltRolloutScheduled"),
    [BuildState.FAILED]: t("failed"),
  };
  const details = [
    ["Status", states[build.state] ?? BuildStateSchema.value[build.state]?.name],
    ["Commit", build.commit],
    ["Image", build.image],
    [t("rolloutOperation"), build.operation?.value],
    [t("error"), build.failure && FailureCodeSchema.value[build.failure.code]?.name],
  ].filter((row): row is [string, string] => typeof row[1] === "string");
  return page("Build", `<section><dl>${details.map(([label, value]) => `<dt>${label}</dt><dd><code>${e(value)}</code></dd>`).join("")}</dl></section>`, 200, { parent: { href: appPath(target), label: t("backToApp") } });
}

function rpcFailure(error: unknown, path?: string): Response {
  if (!(error instanceof ConnectError)) return fail(503);
  switch (error.code) {
    case Code.InvalidArgument: return fail(400);
    case Code.Unauthenticated: return path ? signIn(path) : fail(401);
    case Code.PermissionDenied: return fail(403);
    case Code.NotFound: return fail(404);
    case Code.AlreadyExists:
    case Code.ResourceExhausted:
    case Code.FailedPrecondition: return fail(409);
    default: return fail(503);
  }
}

export function createConsole(config: ConsoleConfig, fetcher: Fetch = fetch) {
  const signInCallback = `${config.origin}/api/auth/callback`;
  const productFlow = authorizationCode(config, fetcher, signInCallback);
  const accountFlow = config.accounts
    ? authorizationCode({ issuer: config.issuer, ...config.accounts }, fetcher, `${config.origin}/api/account/callback`)
    : undefined;
  const registration = config.accounts && accountRegistration(config.accounts);
  const rpc = connectClient(config.coreOrigin, {
    defaultTimeoutMs: 9000,
    fetch(input, init) {
      if (typeof input !== "string") throw new TypeError("Expected a Core RPC URL");
      return fetcher(input, init);
    },
  });
  const rpcHeaders = (session: Session) => ({ authorization: `Bearer ${session.accessToken}` });
  const rpcApp = (session: Session, target: Target) =>
    rpc.apps.getApp({ project: { value: target.project }, app: { value: target.app } }, { headers: rpcHeaders(session) });

  function core(session: AccountSession, path: string, method = "GET", data?: object, requestId?: string,
    read?: { release: string; signal: AbortSignal }): Promise<Response> {
    const headers = new Headers({ Authorization: `Bearer ${session.accessToken}`, Accept: "application/json" });
    if (data) headers.set("Content-Type", "application/json");
    if (requestId) headers.set("X-Request-Id", requestId);
    if (read) headers.set("If-Match", `"${read.release}"`);
    const deadline = AbortSignal.timeout(9000);
    return fetcher(`${config.coreOrigin}${path}`, {
      redirect: "error", signal: read ? AbortSignal.any([deadline, read.signal]) : deadline, method, headers,
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  }

  // Core reauthorizes the grant, provider and approved revision on every listing.
  async function listTools(session: Session, project: string): Promise<Tool[] | number> {
    const response = await core(session, `/v1/projects/${project}/extensions`);
    if (!response.ok) return response.status;
    const data = await response.json() as { items?: unknown[] };
    return (data.items ?? []).map(tool => declaredTool(tool, project)).filter(tool => tool !== undefined);
  }

  async function projectAccess(session: Session, project: string, requestId?: string): Promise<Response> {
    const response = await core(session, `/v1/projects/${project}/apps?pageSize=1`, "GET", undefined, requestId);
    await response.body?.cancel();
    return response;
  }

  async function openPlugin(session: Session, url: URL, target: NonNullable<ReturnType<typeof pluginTarget>>): Promise<Response> {
    const registry = config.uiPlugins;
    const contribution = registry?.forProject(target.project).find(item =>
      item.plugin === target.plugin && item.id === target.contribution);
    if (!contribution || contribution.type !== "page" || !registry?.origin) return fail(404);
    if (target.context && (url.searchParams.size !== 1 || url.searchParams.get("release") !== contribution.releaseDigest)) return fail(404);
    const requestId = random();
    const allowed = await projectAccess(session, target.project, requestId);
    console.info(JSON.stringify({
      event: target.context ? "ui_plugin_context" : "ui_plugin_open",
      requestId, project: target.project, plugin: target.plugin, contribution: target.contribution,
      release: contribution.releaseDigest, coreStatus: allowed.status,
    }));
    if (!allowed.ok) {
      if (allowed.status === 401 && !target.context) return signIn(url.pathname);
      const response = fail(allowed.status === 403 ? 404 : allowed.status);
      response.headers.set("X-Request-Id", requestId);
      return response;
    }
    if (target.context) {
      return Response.json({ type: "spitzli.ui.context", version: 1, project: { id: target.project } }, {
        headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Request-Id": requestId },
      });
    }
    const response = pluginPage(target.project, contribution, url.pathname, config.origin, registry.origin);
    response.headers.set("X-Request-Id", requestId);
    return response;
  }

  async function tools(request: Request, session: Session, url: URL, target: Tools): Promise<Response> {
    const path = url.pathname;
    const json = request.headers.get("accept") === "application/json";
    const listed = await listTools(session, target.project);
    if (typeof listed === "number") return listed === 401 && !json ? signIn(path) : fail(listed);
    if (!target.namespace) {
      if (request.method !== "GET") return fail(405);
      const contributions = config.uiPlugins?.forProject(target.project) ?? [];
      if (contributions.length) {
        const allowed = await projectAccess(session, target.project);
        if (allowed.status === 401) return signIn(path);
        if (allowed.ok) return toolsView(target.project, listed, contributionLinks(target.project, contributions));
      }
      return toolsView(target.project, listed, "");
    }
    const tool = listed.find(item => item.namespace === target.namespace);
    if (!tool) return fail(404);
    if (request.method === "GET") return toolView(target.project, tool);
    if (!tool.view) {
      const response = await core(session, tool.path);
      if (!response.ok) return response.status === 401 ? signIn(path) : fail(response.status);
      return toolView(target.project, tool, await response.json() as Record<string, unknown>);
    }
    const [release] = url.searchParams.getAll("release");
    if (url.searchParams.size !== 1 || !release || !releaseDigest(release)) return fail(400);
    if (release !== tool.release.manifestSha256) return fail(409);
    const response = await core(session, tool.path, "GET", undefined, undefined, { release, signal: request.signal });
    const requestId = response.headers.get("x-request-id");
    const correlated = requestId && /^[a-f0-9]{32}$/.test(requestId) ? requestId : undefined;
    console.info(JSON.stringify({
      event: "project_tool_read", requestId: correlated, project: target.project,
      namespace: tool.namespace, release, coreStatus: response.status,
    }));
    let output: Response;
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 && !json) return signIn(path);
      output = fail(response.status === 412 ? 409 : response.status);
    } else {
      const result = await response.json() as Record<string, unknown>;
      output = json ? Response.json({ values: declaredValues(tool.view, result) }, {
        headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      }) : toolView(target.project, tool, result);
    }
    if (correlated) output.headers.set("X-Request-Id", correlated);
    return output;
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
    const plugin = pluginTarget(login.next);
    if ((!target && !toolTarget && !plugin) || !displayPath(login.next)) return fail(400);
    const token = await productFlow.exchange(code, login.verifier);
    if (!token) return fail(401);
    const session = { id: random(), ...token };
    if (target) {
      try {
        await rpcApp(session, target);
      } catch (error) {
        return rpcFailure(error);
      }
    } else {
      const allowed = plugin ? await projectAccess(session, plugin.project)
        : await core(session, `/v1/projects/${toolTarget?.project}/extensions`);
      if (!allowed.ok) return fail(allowed.status);
    }
    return go(login.next, clearCookie(LOGIN), clearCookie(GITHUB_LINK), sealCookie(config, SESSION, session, session.expires));
  }

  async function beginAccount(register: boolean, target = ""): Promise<Response> {
    if (!accountFlow || (register && !registration)) return fail(404);
    const signUp = register ? registration : undefined;
    const settings = !register && target === "settings";
    const next = !register && panelDestination("account", config, target) ? target : undefined;
    const login = await accountFlow.begin(signUp?.scopes, signUp?.prompt);
    return go(login.destination, sealCookie(config, ACCOUNT_LOGIN, {
      state: login.state, verifier: login.verifier, register, settings, next,
    }, now() + 600));
  }

  async function finishAccount(request: Request, url: URL): Promise<Response> {
    if (!accountFlow) return fail(404);
    const login = openCookie<AccountLogin>(config, request, ACCOUNT_LOGIN);
    const code = url.searchParams.get("code") ?? "";
    const state = url.searchParams.get("state") ?? "";
    if (!login || !code || code.length > 1024 || !sameSecret(login.state, state)) return fail(400);
    if (login.register && !registration) return fail(404);
    const token = await accountFlow.exchange(code, login.verifier);
    if (!token) return fail(401);
    // A personal sign-in never joins an invitation or opens a tenant session.
    if (login.settings && !login.register && config.accounts?.scopes.split(/\s+/).includes("urn:zitadel:iam:org:project:id:zitadel:aud")) {
      const me = await fetcher(config.issuer + "/oidc/v1/userinfo", {
        headers: { authorization: `Bearer ${token.accessToken}` }, redirect: "error", signal: AbortSignal.timeout(6000),
      });
      if (!me.ok) return fail(401);
      const info = await me.json() as {sub?:unknown;email_verified?:unknown};
      if (typeof info.sub !== "string" || !info.sub || info.email_verified !== true) return fail(403);
      return go("/account/settings", clearCookie(ACCOUNT_LOGIN), clearCookie(ACCOUNT_SESSION),
        sealCookie(config, PROFILE_SESSION, token, Math.min(token.expires, now()+900)));
    }
    const assured = login.register ? await core(token, "/v1/account/register", "POST") : await signInAccount(token);
    if (!assured.ok) {
      const response = assured.status === 403
        ? page(t("accountPendingApproval"), `<section><p>${t("verifyEmailHint")}</p><a href="/account/sign-in">${t("signIn")}</a></section>`, 403)
        : fail(assured.status);
      response.headers.append("Set-Cookie", clearCookie(ACCOUNT_LOGIN));
      return response;
    }
    const next = login.next && panelDestination("account", config, login.next) ? login.next : "/account";
    return go(login.settings ? "/account/settings" : next, clearCookie(ACCOUNT_LOGIN), clearCookie(PROFILE_SESSION), sealCookie(config, ACCOUNT_SESSION, token, token.expires));
  }

  // Organization-only Core routes no personal workspace (404). There an account invited by the operator
  // joins its organization as owner on its first sign-in (state "invited" only); every sign-in then reads
  // the workspaces. A refused join never blocks the sign-in: the account page shows what it can reach.
  async function signInAccount(token: AccountSession): Promise<Response> {
    const personal = await core(token, "/v1/account/personal-workspace", "POST");
    if (personal.status !== 404) return personal;
    // A customer join is best effort: no Core answer, refusal or timeout may block sign-in.
    try {
      const setup = await core(token, "/v1/account/customer-setup");
      const state = setup.ok ? (await setup.json().catch(() => ({})) as { state?: string }).state : undefined;
      if (state === "invited") {
        const joined = await core(token, "/v1/account/customer-setup/join", "POST");
        if (!joined.ok) {
          console.warn(JSON.stringify({ event: "customer_invitation_join_refused", status: joined.status,
            request_id: joined.headers.get("x-request-id") }));
        }
      }
    } catch (error) {
      console.warn(JSON.stringify({ event: "customer_invitation_join_unavailable",
        error: error instanceof Error ? error.name : "unknown" }));
    }
    return core(token, "/v1/account/workspaces");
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

  return withShell({ branding: config.branding,
    pluginNavigation: () => accountNavigation(config, context.getStore()?.path ?? ""),
    fallbackLocale: p=>p==="/account/plugins" || p.startsWith("/account/plugins/") || p==="/account/settings" || config.customerBilling && (p==="/account" || p.startsWith("/account/organizations/")) ? "en" : undefined, operator: false, accounts: !!accountFlow, updates: false }, async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      if (request.method === "GET" && path === "/account/passkey.js") return new Response(passkeyScript,{headers:{"Content-Type":"text/javascript; charset=utf-8","X-Content-Type-Options":"nosniff"}});
      const session = openCookie<Session>(config, request, SESSION);
      if (accountFlow && (config.uiPlugins || path.startsWith("/account/plugins"))) {
        const panel = await panelPages("account", config, fetcher, request,
          openCookie<AccountSession>(config, request, ACCOUNT_SESSION),
          () => go("/account/sign-in?next=" + encodeURIComponent(path), clearCookie(ACCOUNT_SESSION)));
        if (panel) return panel;
      }
      if (request.method === "POST" && path === "/logout") {
        if (request.headers.get("origin") !== config.origin) return fail(403);
        return go("/", clearCookie(SESSION), clearCookie(LOGIN), clearCookie(GITHUB_LINK),
          clearCookie(ACCOUNT_LOGIN), clearCookie(ACCOUNT_SESSION), clearCookie(PROFILE_SESSION));
      }
      if (request.method === "GET") {
        if (path === "/docs") return Response.redirect(PUBLIC_DOCS, 308);
        if (path === "/docs/openapi.json") return Response.redirect(PUBLIC_OPENAPI, 308);
        if (path === "/plugin-bridge.js" && config.uiPlugins?.origin) {
          return new Response(browserBridge, {
            headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
          });
        }
        if (path === "/project-tool.js") return new Response(projectToolScript, {
          headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
        });
        if (path === "/copy.js") return new Response(copyScript, {
          headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
        });
        if (path === "/") {
          if (accountFlow && config.branding && config.customerBilling) {
            return page(gettext("Customer portal"),`<section class="portal-welcome"><p>${gettext("Manage your organization, open your applications and review your subscriptions.")}</p>
              <a class="sz-button" data-variant="primary" href="/account">${t("signIn")}</a>
              <p class="notice">${gettext("New here? Use the invitation sent to your email address to set up your account.")}</p></section>`);
          }
          const signUp = registration ? `<a href="/register">${t("createAccount")}</a>` : "";
          const account = accountFlow ? `<a class="sz-button" data-variant="primary" href="/account">${t("backToAccount")}</a>` : "";
          return page(accountFlow ? t("signIn") : t("openApp"), `<nav>${account}${signUp}${config.branding ? "" : `<a href="${PUBLIC_DOCS}">${t("apiReference")}</a>`}</nav><section><form action="/open"><label for="project">${t("projectID")}</label><input id="project" name="project" inputmode="numeric" pattern="[1-9][0-9]{0,18}" required><label for="app">${t("appID")}</label><input id="app" name="app" inputmode="numeric" pattern="[1-9][0-9]{0,18}" required><button type="submit"${accountFlow ? ' class="secondary"' : ""}>${t("openApp")}</button></form></section>`);
        }
        if (path === "/open") {
          const project = url.searchParams.get("project"), app = url.searchParams.get("app");
          return id(project) && id(app) ? go(appPath({ project, app })) : fail(400);
        }
        if (path === "/login") return await beginLogin(url);
        if (path === "/api/auth/callback") return await finishLogin(request, url);
        if (path === "/register" || path === "/account/sign-in") return await beginAccount(path === "/register", url.searchParams.get("next") ?? "");
        if (path === "/api/account/callback") return await finishAccount(request, url);
        if (path === "/api/github/callback") return await finishGithub(request, url, session);
      }
      if (path === "/account/settings") {
        const account = accountFlow ? openCookie<AccountSession>(config, request, ACCOUNT_SESSION) ?? openCookie<AccountSession>(config, request, PROFILE_SESSION) : session;
        if (!account) return go(accountFlow ? "/account/sign-in?next=settings" : "/");
        if (request.method === "GET") return await settingsPage(request, config, fetcher, account);
        if (request.method !== "POST") return fail(405, true);
        if (request.headers.get("origin") !== config.origin) return fail(403, true);
        if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/x-www-form-urlencoded") return fail(400, true);
        const form = await request.formData().catch(() => undefined);
        if (form?.has("security")) return await updateSecurity(config,account,fetcher,path,form);
        const values = form && preferenceCookies(form, config.branding);
        return values ? go(path, ...values) : fail(400, true);
      }
      if (path === "/account" || path.startsWith("/account/")) {
        if (!accountFlow) return fail(404, true);
        const account = openCookie<AccountSession>(config, request, ACCOUNT_SESSION);
        if (!account) return go("/account/sign-in");
        return await accountManagement(request, url, config.origin,
          (apiPath, method, data) => core(account, apiPath, method, data),
          () => go("/account/sign-in", clearCookie(ACCOUNT_SESSION)), config.customerBilling, fetcher);
      }
      const plugin = pluginTarget(path);
      if (plugin) {
        if (request.method !== "GET") return fail(405);
        if (plugin.context && request.headers.get("sec-fetch-site") !== "same-origin") return fail(404);
        if (!session) return plugin.context ? fail(401) : signIn(path);
        return await openPlugin(session, url, plugin);
      }
      const toolTarget = toolsOf(path);
      if (toolTarget) {
        if (request.method !== "GET" && request.method !== "POST") return fail(405);
        if (request.method === "POST" && request.headers.get("origin") !== config.origin) return fail(403);
        if (!session) return request.headers.get("accept") === "application/json" ? fail(401)
          : signIn(request.method === "GET" ? path : `/projects/${toolTarget.project}/tools`);
        return await tools(request, session, url, toolTarget);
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
          return page(t("verificationFailed"), `<section><p>${result === "denied" ? t("githubAccessDenied") : t("verificationIncomplete")}</p></section>`, result === "denied" ? 403 : 503, { parent: { href: path, label: t("backToGitHubConnection") } });
        }
        return githubView(target, await response.json() as { linked: boolean; repositoryId: string });
      }
      try {
        if (target.build) {
          const build = await rpc.apps.getAppBuild({
            project: { value: target.project }, app: { value: target.app }, build: { value: target.build },
          }, { headers: rpcHeaders(session) });
          return buildView(target, build);
        }
        const app = await rpcApp(session, target);
        return appView(app.name || "App", target);
      } catch (error) {
        return rpcFailure(error, path);
      }
    } catch {
      return fail(503);
    }
  });
}

if (import.meta.main) {
  const file = Bun.argv[2];
  if (!file) throw new Error("Usage: bun apps/console/server.ts PATH_TO_CONFIG_JSON");
  const config = loadConfig(file);
  const forwarding = clientIpForwarding(config, fetch);
  const handle = createConsole(config, forwarding.fetcher);
  Bun.serve({
    hostname: config.bind, port: config.port, maxRequestBodySize: 32768,
    fetch: (request, server) => forwarding.run(request, server.requestIP(request)?.address, () => handle(request)),
  });
}
