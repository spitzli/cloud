import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import issuers from "../../tests/customer-issuers.json";
import { challenge, loadConfig, now, sealCookie, type ConsoleConfig, type Fetch } from "./auth.js";
import { createConsole } from "./server.js";
import { declaredTool, declaredValues, toolView } from "./plugin-tool.js";

test("Console accepts only canonical customer issuers", () => {
  const directory = mkdtempSync(join(tmpdir(), "spitzli-console-issuer-"));
  try {
    const file = join(directory, "console.json");
    writeFileSync(join(directory, "key"), "1".repeat(64), { mode: 0o600 });
    for (const [issuer, accepted] of issuers) {
      writeFileSync(file, JSON.stringify({
        origin: "https://console.example", coreOrigin: "https://core.example", issuer,
        clientId: "console-product", scopes: "openid", sessionKeyFile: "key",
      }));
      if (accepted) expect(loadConfig(file).issuer).toBe(String(issuer));
      else expect(() => loadConfig(file), String(issuer)).toThrow();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// setup: the account's customer-setup state (404 none); join: the join answer. A refused join
// (409, 500) or a transport failure ("reject": the fetch promise rejects, as on a timeout) never
// blocks the sign-in, and only an "invited" account calls join at all.
test.each([
  { setup: "reject", join: 200, joins: false },
  { setup: "invited", join: "reject", joins: true },
  { setup: 404, join: 404, joins: false },
  { setup: "invited", join: 200, joins: true },
  { setup: "invited", join: 409, joins: true },
  { setup: "invited", join: 500, joins: true },
  { setup: "joined", join: 200, joins: false },
  { setup: "started", join: 200, joins: false },
])("Account sign-in on organization-only Core (%p)", async ({ setup, join: joinStatus, joins }) => {
  const directory = mkdtempSync(join(tmpdir(), "spitzli-console-orgonly-"));
  try {
    const file = join(directory, "console.json");
    writeFileSync(join(directory, "key"), "1".repeat(64), { mode: 0o600 });
    const issuer = "https://login.example";
    writeFileSync(file, JSON.stringify({
      origin: "https://console.example", coreOrigin: "https://core.example", issuer, clientId: "console-product",
      scopes: "openid", sessionKeyFile: "key", accounts: { clientId: "console-account", scopes: "openid email" },
    }));
    const config = loadConfig(file);
    const calls: string[] = [];
    const fetcher: Fetch = (url, init) => {
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return Promise.resolve(Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` }));
      }
      if (url === `${issuer}/token`) return Promise.resolve(Response.json({ access_token: "t", token_type: "Bearer", expires_in: 300 }));
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/personal-workspace")) return Promise.resolve(new Response(null, { status: 404 }));
      if (url.endsWith("/customer-setup")) {
        if (setup === "reject") return Promise.reject(new DOMException("deadline", "TimeoutError"));
        return Promise.resolve(setup === 404 ? new Response(null, { status: 404 }) : Response.json({ name: "N", slug: "n", state: setup }));
      }
      if (url.endsWith("/customer-setup/join")) {
        if (joinStatus === "reject") return Promise.reject(new TypeError("connection refused"));
        return Promise.resolve(Response.json({}, { status: joinStatus }));
      }
      return Promise.resolve(Response.json({ items: [] }));
    };
    const console = createConsole(config, fetcher);
    const kickoff = await console(new Request(`${config.origin}/account/sign-in`));
    const state = new URL(kickoff.headers.get("location")!).searchParams.get("state");
    const callback = await console(new Request(`${config.origin}/api/account/callback?code=c&state=${state}`, {
      headers: { cookie: kickoff.headers.getSetCookie()[0]!.split(";")[0]! },
    }));
    expect(callback.headers.get("location")).toBe("/account");
    expect(calls).toEqual([`POST ${config.coreOrigin}/v1/account/personal-workspace`,
      `GET ${config.coreOrigin}/v1/account/customer-setup`,
      ...joins ? [`POST ${config.coreOrigin}/v1/account/customer-setup/join`] : [],
      `GET ${config.coreOrigin}/v1/account/workspaces`]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Account sign-in supports an OIDC issuer path with signup disabled by default", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spitzli-console-oidc-"));
  try {
    const file = join(directory, "console.json");
    writeFileSync(join(directory, "key"), "1".repeat(64), { mode: 0o600 });
    const settings = {
      origin: "https://console.example", coreOrigin: "https://core.example",
      issuer: "https://login.example/realms/customers", clientId: "console-product",
      scopes: "openid api.read", sessionKeyFile: "key",
      accounts: { clientId: "console-account", scopes: "openid email" },
    };
    writeFileSync(file, JSON.stringify(settings));
    const config = loadConfig(file);
    const authorize = `${settings.issuer}/protocol/openid-connect/auth`;
    const token = `${settings.issuer}/protocol/openid-connect/token`;
    const calls: string[] = [];
    let verifierChallenge = "";
    const fetcher: Fetch = (url, init) => {
      calls.push(url);
      if (url === `${settings.issuer}/.well-known/openid-configuration`) {
        return Promise.resolve(Response.json({ issuer: settings.issuer, authorization_endpoint: authorize, token_endpoint: token }));
      }
      if (url === token) {
        const body = init?.body as URLSearchParams;
        expect(body.get("client_id")).toBe(settings.accounts.clientId);
        expect(challenge(body.get("code_verifier")!)).toBe(verifierChallenge);
        return Promise.resolve(Response.json({ access_token: "account-token", token_type: "Bearer", expires_in: 300 }));
      }
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer account-token");
      return Promise.resolve(Response.json({ workspace: "1" }));
    };
    const console = createConsole(config, fetcher);
    expect(await (await console(new Request(`${config.origin}/`))).text()).not.toContain('href="/register"');
    expect((await console(new Request(`${config.origin}/register`))).status).toBe(404);
    expect(calls).toEqual([]);
    const kickoff = await console(new Request(`${config.origin}/account/sign-in?scope=attacker&organization=attacker`));
    const destination = new URL(kickoff.headers.get("location")!);
    expect(destination.origin + destination.pathname).toBe(authorize);
    expect(destination.searchParams.get("scope")).toBe("openid email");
    expect(destination.searchParams.get("prompt")).toBeNull();
    expect(destination.searchParams.get("code_challenge_method")).toBe("S256");
    verifierChallenge = destination.searchParams.get("code_challenge")!;
    const proof = kickoff.headers.getSetCookie()[0]!.split(";")[0]!;
    const callback = await console(new Request(`${config.origin}/api/account/callback?code=c&state=${destination.searchParams.get("state")}`, {
      headers: { cookie: proof },
    }));
    expect(callback.headers.get("location")).toBe("/account");
    expect(calls).toEqual([`${settings.issuer}/.well-known/openid-configuration`, token, `${config.coreOrigin}/v1/account/personal-workspace`]);

    const wrongRealm = createConsole(config, () => Promise.resolve(Response.json({
      issuer: "https://login.example/realms/other", authorization_endpoint: authorize, token_endpoint: token,
    })));
    expect((await wrongRealm(new Request(`${config.origin}/account/sign-in`))).status).toBe(503);

    const wrongOrigin = createConsole(config, () => Promise.resolve(Response.json({
      issuer: settings.issuer, authorization_endpoint: authorize, token_endpoint: "https://other.example/token",
    })));
    expect((await wrongOrigin(new Request(`${config.origin}/account/sign-in`))).status).toBe(503);

    writeFileSync(file, JSON.stringify({ ...settings, accounts: {
      ...settings.accounts, registration: { scopes: "register\n" },
    } }));
    expect(() => loadConfig(file)).toThrow("Invalid dedicated Console account identity profile");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Signup uses only trusted provider settings and disabling it closes pending callbacks", async () => {
  const config: ConsoleConfig = {
    origin: "https://console.example", issuer: "https://login.example", coreOrigin: "https://core.example",
    clientId: "product-console", scopes: "openid", key: Buffer.alloc(32, 4), bind: "127.0.0.1", port: 3000,
    accounts: { clientId: "account-console", scopes: "openid email", registration: { scopes: "onboarding:new", prompt: false } },
  };
  const calls: string[] = [];
  const fetcher: Fetch = url => {
    calls.push(url);
    if (url.endsWith("/.well-known/openid-configuration")) return Promise.resolve(Response.json({ issuer: config.issuer,
      authorization_endpoint: `${config.issuer}/authorize`, token_endpoint: `${config.issuer}/token` }));
    if (url.endsWith("/token")) return Promise.resolve(Response.json({ access_token: "account-token", token_type: "Bearer", expires_in: 300 }));
    return Promise.resolve(Response.json({ workspace: "1" }));
  };
  const console = createConsole(config, fetcher);
  expect(await (await console(new Request(`${config.origin}/`))).text()).toContain('href="/register"');
  const kickoff = await console(new Request(`${config.origin}/register?scope=attacker&prompt=attacker`));
  const destination = new URL(kickoff.headers.get("location")!);
  expect(destination.searchParams.get("scope")).toBe("openid email onboarding:new");
  expect(destination.searchParams.get("prompt")).toBeNull();
  const proof = kickoff.headers.getSetCookie()[0]!.split(";")[0]!;
  const response = await console(new Request(`${config.origin}/api/account/callback?code=c&state=${destination.searchParams.get("state")}`, {
    headers: { cookie: proof },
  }));
  expect(response.headers.get("location")).toBe("/account");
  expect(calls.at(-1)).toBe(`${config.coreOrigin}/v1/account/register`);

  const legacyAccounts = { clientId: "account-console", scopes: "openid email", registrationOrganization: "123" };
  const legacy = createConsole({ ...config, accounts: legacyAccounts }, fetcher);
  const legacyKickoff = await legacy(new Request(`${config.origin}/register`));
  const legacyDestination = new URL(legacyKickoff.headers.get("location")!);
  expect(legacyDestination.searchParams.get("scope")).toBe("openid email urn:zitadel:iam:org:id:123");
  expect(legacyDestination.searchParams.get("prompt")).toBe("create");

  const disabled = createConsole({ ...config, accounts: { ...legacyAccounts, registration: false } }, fetcher);
  calls.length = 0;
  expect((await disabled(new Request(`${config.origin}/register`))).status).toBe(404);
  expect((await disabled(new Request(`${config.origin}/api/account/callback?code=c&state=${destination.searchParams.get("state")}`, {
    headers: { cookie: proof },
  }))).status).toBe(404);
  expect(calls).toEqual([]);
});

test("Console authenticates with PKCE and confirms the repository using the same browser session", async () => {
  const config: ConsoleConfig = {
    origin: "https://console.example",
    issuer: "https://login.example",
    coreOrigin: "https://core.example",
    clientId: "test-console",
    scopes: "openid urn:zitadel:iam:org:project:id:123:aud",
    key: Buffer.alloc(32, 1),
    bind: "127.0.0.1",
    port: 3000,
  };
  const path = "/projects/1/apps/2";
  const corePath = `${config.coreOrigin}/v1${path}`;
  const rpcApp = `${config.coreOrigin}/spitzli.cloud.v1.Apps/GetApp`;
  const rpcBuild = `${config.coreOrigin}/spitzli.cloud.v1.Apps/GetAppBuild`;
  const authorize = `${config.issuer}/oauth/v2/authorize`;
  const tokenEndpoint = `${config.issuer}/oauth/v2/token`;
  const state = "a".repeat(43);
  let stateSession = "";
  let loginChallenge = "";
  let exchanges = 0;
  let linked = false;
  let appError: { code: string; status: number } | undefined;
  const rpcCalls: string[] = [];

  const fetcher: Fetch = async (url, init) => {
    if (url === `${config.issuer}/.well-known/openid-configuration`) {
      return Response.json({ issuer: config.issuer, authorization_endpoint: authorize, token_endpoint: tokenEndpoint });
    }
    if (url === tokenEndpoint) {
      const body = init?.body as URLSearchParams;
      expect(body.get("redirect_uri")).toBe(`${config.origin}/api/auth/callback`);
      expect(challenge(body.get("code_verifier")!)).toBe(loginChallenge);
      return Response.json({ access_token: "oidc-test-token", token_type: "Bearer", expires_in: 300 });
    }
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer oidc-test-token");
    if (url === rpcApp || url === rpcBuild) {
      expect(init?.method).toBe("POST");
      const headers = new Headers(init?.headers);
      expect(headers.get("content-type")).toBe("application/json");
      expect(headers.get("connect-protocol-version")).toBe("1");
      expect(headers.get("connect-timeout-ms")).toBe("9000");
      expect(JSON.parse(await new Response(init?.body).text()) as object).toEqual({
        project: { value: "1" }, app: { value: "2" }, ...(url === rpcBuild ? { build: { value: "3" } } : {}),
      });
      rpcCalls.push(url);
      if (url === rpcBuild) return Response.json({ state: "BUILD_STATE_DEPLOYMENT_QUEUED", commit: "a".repeat(40) });
      if (appError) return Response.json({ code: appError.code, message: "private details" }, { status: appError.status });
      return Response.json({ name: "<test fixture>" });
    }
    if (url === `${corePath}/github-connection/authorize`) {
      stateSession = JSON.parse(String(init?.body)).session;
      expect(stateSession).toMatch(/^[A-Za-z0-9_-]{43}$/);
      return Response.json({ authorizationUrl: `https://github.com/login/oauth/authorize?state=${state}` });
    }
    if (url === `${corePath}/github-connection/complete`) {
      expect(JSON.parse(String(init?.body))).toEqual({ session: stateSession, state, code: "fixture-code" });
      exchanges++;
      linked = true;
      return Response.json({ linked, repositoryId: "789" });
    }
    if (url === `${corePath}/github-connection`) {
      if (init?.method === "DELETE") {
        linked = false;
        return new Response(null, { status: 204 });
      }
      return Response.json({ linked, repositoryId: "789" });
    }
    return new Response(null, { status: 403 });
  };

  const console = createConsole(config, fetcher);
  const local = (url: string, init?: RequestInit) => console(new Request(config.origin + url, init));
  const cookie = (response: Response, prefix: string) =>
    response.headers.getSetCookie().find((item) => item.startsWith(prefix + "="))!.split(";")[0]!;
  const login = await local(`/login?next=${path}/github`);
  const loginUrl = new URL(login.headers.get("location")!);
  loginChallenge = loginUrl.searchParams.get("code_challenge")!;
  const loginCookie = cookie(login, "__Host-spitzli-login");
  const session = await local(`/api/auth/callback?code=login-code&state=${loginUrl.searchParams.get("state")}`, { headers: { Cookie: loginCookie } });
  expect(session.headers.get("location")).toBe(`${path}/github`);
  const sessionCookie = cookie(session, "__Host-spitzli-session");
  expect(sessionCookie).not.toContain("oidc-test-token");

  expect((await local(`${path}/github/connect`, { method: "POST", headers: { Cookie: sessionCookie } })).status).toBe(403);
  const begin = await local(`${path}/github/connect`, { method: "POST", headers: { Cookie: sessionCookie, Origin: config.origin } });
  expect(begin.headers.get("location")).toBe(`https://github.com/login/oauth/authorize?state=${state}`);
  const linkCookie = cookie(begin, "__Host-spitzli-github-link");
  const callback = `/api/github/callback?code=fixture-code&state=${state}`;
  expect((await local(callback, { headers: { Cookie: linkCookie } })).status).toBe(400);
  const done = await local(callback, { headers: { Cookie: `${sessionCookie}; ${linkCookie}` } });
  expect(done.headers.get("location")).toBe(`${path}/github`);
  expect(exchanges).toBe(1);
  expect(await (await local(`${path}/github`, { headers: { Cookie: sessionCookie } })).text()).toContain("Zugriff verifiziert");

  expect((await local(`${path}/builds/3`)).status).toBe(303);
  expect(await (await local(`${path}/builds/3`, { headers: { Cookie: sessionCookie } })).text()).toContain("Image gebaut, Rollout eingeplant");
  expect(await (await local(path, { headers: { Cookie: sessionCookie } })).text()).toContain("&lt;test fixture&gt;");
  expect((await local("/projects/5/apps/2/github", { headers: { Cookie: sessionCookie } })).status).toBe(403);
  expect(rpcCalls).toEqual([rpcApp, rpcBuild, rpcApp]);

  appError = { code: "unauthenticated", status: 401 };
  const expired = await local(path, { headers: { Cookie: sessionCookie } });
  expect(expired.headers.get("location")).toBe(`/login?next=${encodeURIComponent(path)}`);
  appError = { code: "permission_denied", status: 403 };
  const denied = await local(path, { headers: { Cookie: sessionCookie } });
  expect(denied.status).toBe(403);
  expect(await denied.text()).not.toContain("private details");
  const retry = await local(`/login?next=${path}`);
  const retryUrl = new URL(retry.headers.get("location")!);
  loginChallenge = retryUrl.searchParams.get("code_challenge")!;
  const deniedCallback = await local(`/api/auth/callback?code=login-code&state=${retryUrl.searchParams.get("state")}`, {
    headers: { Cookie: cookie(retry, "__Host-spitzli-login") },
  });
  expect(deniedCallback.status).toBe(403);
  expect(deniedCallback.headers.getSetCookie().some((item) => item.startsWith("__Host-spitzli-session="))).toBe(false);
});

test("Console lists only Core-confirmed project tools and escapes their results", async () => {
  const config: ConsoleConfig = {
    origin: "https://console.example", issuer: "https://login.example", coreOrigin: "https://core.example",
    clientId: "test-console", scopes: "openid", key: Buffer.alloc(32, 2), bind: "127.0.0.1", port: 3000,
  };
  const authorize = `${config.issuer}/oauth/v2/authorize`, tokenEndpoint = `${config.issuer}/oauth/v2/token`;
  const tool = "/v1/projects/1/extensions/acme.notes.v1/summary";
  const calls: string[] = [];
  const fetcher: Fetch = async (url) => {
    if (url === `${config.issuer}/.well-known/openid-configuration`) {
      return Response.json({ issuer: config.issuer, authorization_endpoint: authorize, token_endpoint: tokenEndpoint });
    }
    if (url === tokenEndpoint) return Response.json({ access_token: "oidc-test-token", token_type: "Bearer", expires_in: 300 });
    calls.push(url.slice(config.coreOrigin.length));
    if (url === `${config.coreOrigin}/v1/projects/1/extensions`) {
      return Response.json({ items: [
        { namespace: "acme.notes.v1", title: "<Notes>", path: tool },
        { namespace: "acme.other.v1", title: "Elsewhere", path: "/v1/projects/2/extensions/acme.other.v1/x" },
      ] });
    }
    if (url === `${config.coreOrigin}${tool}`) return Response.json({ summary: "<b>ok</b>", count: 2 });
    return new Response(null, { status: 403 });
  };
  const console = createConsole(config, fetcher);
  const kickoff = await console(new Request(`${config.origin}/login?next=${encodeURIComponent("/projects/1/tools")}`));
  const state = new URL(kickoff.headers.get("location")!).searchParams.get("state")!;
  const login = kickoff.headers.getSetCookie()[0]!.split(";")[0]!;
  const signedIn = await console(new Request(`${config.origin}/api/auth/callback?code=c&state=${state}`, { headers: { cookie: login } }));
  expect(signedIn.headers.get("location")).toBe("/projects/1/tools");
  const cookie = signedIn.headers.getSetCookie().find(value => value.startsWith("__Host-spitzli-session="))!.split(";")[0]!;
  const open = (path: string, init: RequestInit = {}) => console(new Request(config.origin + path, { ...init, headers: { cookie, ...init.headers } }));

  const listing = await (await open("/projects/1/tools")).text();
  expect(listing).toContain('href="/projects/1/tools/acme.notes.v1">&lt;Notes&gt;</a>');
  expect(listing).not.toContain("Elsewhere");
  expect((await open("/projects/1/tools/acme.other.v1")).status).toBe(404);
  expect((await open("/projects/1/tools/acme.notes.v1", { method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
  const result = await open("/projects/1/tools/acme.notes.v1", { method: "POST", headers: { origin: config.origin } });
  expect(result.status).toBe(200);
  const html = await result.text();
  expect(html).toContain("<code>&lt;b&gt;ok&lt;/b&gt;</code>");
  expect(html).toContain("<dt>count</dt><dd><code>2</code></dd>");
  expect(calls.filter(path => path === tool)).toHaveLength(1);
  expect((await open("/projects/1/tools/acme.notes.v1", { method: "DELETE" })).status).toBe(405);
});

test("Declarative tools render bounded text from the approved view", async () => {
  const descriptor = {
    namespace: "acme.status.v1", title: "Status", path: "/v1/projects/1/extensions/acme.status.v1/status",
    release: { version: "0.1.1", manifestSha256: "a".repeat(64) },
    view: { version: 1, actionLabel: "<Load>", fields: [{ field: "status", label: "<Status>" }] },
  };
  const declared = declaredTool(descriptor, "1");
  if (!declared?.view) throw new Error("Missing declarative tool");

  expect(declaredTool(descriptor, "2")).toBeUndefined();
  expect(declaredTool({ ...descriptor, path: descriptor.path + "/../../accounts" }, "1")).toBeUndefined();
  expect(declaredValues(declared.view, { status: { unsafe: true } })).toEqual(["—"]);
  const page = toolView("1", declared, { status: "<img src=x>", privateValue: "ignored" });
  expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
  const html = await page.text();
  expect(html).toContain("&lt;img src=x&gt;");
  expect(html).toContain("&lt;Status&gt;");
  expect(html).toContain("&lt;Load&gt;");
  expect(html).not.toContain("privateValue");
  expect(html).not.toContain("ignored");
});

test("Account management uses scoped routes and keeps invitation credentials out of redirects", async () => {
  const config: ConsoleConfig = {
    origin: "https://console.example", issuer: "https://login.example", coreOrigin: "https://core.example",
    clientId: "product-console", scopes: "openid", key: Buffer.alloc(32, 3), bind: "127.0.0.1", port: 3000,
    accounts: { clientId: "account-console", scopes: "openid email", registrationOrganization: "8" },
  };
  const secret = "a".repeat(64);
  const correlation = "b".repeat(32);
  const mutations: Array<[string, string, unknown]> = [];
  const org = { id: "15", name: "<Team>", slug: "my-team", role: "owner" };
  const workspace = { id: "22", name: "Team-Workspace", organizationId: "15" };
  const member = { principal: "44", email: "worker@example.test", role: "owner" };
  const api = "/v1/account";
  const policies = {
    predefined: [{ id: "viewer", name: "Reader", permissions: ["apps.read"], disabled: false }],
    custom: [{ id: "55", name: "Operator team", permissions: ["apps.read"], revision: 3, disabled: false }],
    availablePermissions: ["apps.read", "apps.update"],
  };
  const data = (items: unknown[]) => ({ items });
  const fixtures: Record<string, unknown> = {
    [api + "/organizations"]: data([org, { ...org, id: "1/escape" }]),
    [api + "/organizations/15"]: org,
    [api + "/organizations/15/workspaces"]: data([workspace]),
    [api + "/organizations/15/members"]: data([member]),
    [api + "/organizations/15/invitations"]: data([]),
    [api + "/workspaces"]: data([workspace, { id: "17", personal: true }]),
    [api + "/workspaces/22"]: workspace,
    [api + "/workspaces/22/projects"]: data([{ id: "33", name: "Team-Projekt", icon: "rocket" }]),
    [api + "/workspaces/22/members"]: data([member]),
    [api + "/workspaces/22/roles"]: policies,
    [api + "/projects/33/members"]: { items: [], workspace: "22", canManageAdmins: true },
    [api + "/transfers"]: { principal: "44", items: [{
      id: "77", kind: "workspace", resourceId: "22", destinationKind: "account", destinationId: "44", proposedBy: "43",
      status: "pending", expiresAt: 2000000000, canAccept: true, canCancel: false,
    }] },
  };
  const fixturesResponse = (url: string, init?: RequestInit): Response => {
    if (url === config.issuer + "/.well-known/openid-configuration") {
      return Response.json({ issuer: config.issuer, authorization_endpoint: config.issuer + "/authorize", token_endpoint: config.issuer + "/token" });
    }
    if (url === config.issuer + "/token") return Response.json({ access_token: "account-fixture", token_type: "Bearer", expires_in: 300 });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer account-fixture");
    const path = url.slice(config.coreOrigin.length);
    if (init?.method !== "GET") {
      mutations.push([init?.method ?? "GET", path, typeof init?.body === "string" ? JSON.parse(init.body) as unknown : null]);
      if (path === api + "/organizations/15/invitations") {
        return Response.json({ id: "66", token: secret, expiresAt: 2000000000 }, { status: 201, headers: { "X-Request-Id": correlation } });
      }
      if (path === api + "/organizations/15/workspaces" || path === api + "/workspaces") return Response.json(workspace, { status: 201 });
      return new Response(null, { status: 204 });
    }
    return path in fixtures ? Response.json(fixtures[path]) : new Response(null, { status: 404 });
  };
  const fetcher: Fetch = (url, init) => Promise.resolve(fixturesResponse(url, init));
  const console = createConsole(config, fetcher);
  const kickoff = await console(new Request(config.origin + "/account/sign-in"));
  const state = new URL(kickoff.headers.get("location")!).searchParams.get("state")!;
  const login = kickoff.headers.getSetCookie()[0]!.split(";")[0]!;
  const signedIn = await console(new Request(config.origin + `/api/account/callback?code=c&state=${state}`, { headers: { cookie: login } }));
  const cookie = signedIn.headers.getSetCookie().find(value => value.startsWith("__Host-spitzli-account-session="))!.split(";")[0]!;
  const open = (path: string) => console(new Request(config.origin + path, { headers: { cookie } }));
  const post = (path: string, values: Record<string, string>, origin = config.origin) =>
    console(new Request(config.origin + path, { method: "POST", headers: { cookie, origin }, body: new URLSearchParams(values) }));

  const home = await (await open("/account")).text();
  expect(home).toContain('href="/account/organizations/15">&lt;Team&gt;');
  expect(home).toContain("Persönlicher Workspace");
  expect(home).not.toContain("1/escape");
  expect(home).not.toContain("account-fixture");

  const orgPage = await (await open("/account/organizations/15")).text();
  expect(orgPage).toContain('href="/account/workspaces/22">Team-Workspace');
  expect(orgPage).toContain("Organisations-IAM");
  const workspacePage = await (await open("/account/workspaces/22")).text();
  expect(workspacePage).toContain("<h1>Team-Workspace</h1>");
  expect(workspacePage).toContain('href="/account/projects/33/iam"><span aria-hidden="true">▲</span> Team-Projekt');
  expect(workspacePage).toContain('action="/account/workspaces/22/projects/new"');
  const workspaceIam = await (await open("/account/workspaces/22/iam")).text();
  expect(workspaceIam).toContain('value="55:3"');
  expect((await (await open("/account/projects/33/iam")).text())).toContain('label="worker@example.test"');

  const invalidOrigins = await post("/account/organizations/15/invitations/new", { email: "new@example.test", role: "member" }, "https://evil.example");
  expect(invalidOrigins.status).toBe(403);
  expect(mutations).toHaveLength(1);
  const invitation = await post("/account/organizations/15/invitations/new", { email: "new@example.test", role: "member" });
  expect(invitation.status).toBe(200);
  expect(invitation.headers.get("Location")).toBeNull();
  expect(invitation.headers.get("Cache-Control")).toBe("no-store");
  expect(invitation.headers.get("X-Request-Id")).toBe(correlation);
  expect(await invitation.text()).toContain(secret);
  const redeemed = await post("/account/organization-invitations/accept", { token: secret });
  expect(redeemed.headers.get("Location")).toBe("/account");

  const orgWorkspace = await post("/account/organizations/15/workspaces/new", { name: "Neuer Workspace" });
  expect(orgWorkspace.headers.get("Location")).toBe("/account/workspaces/22");
  expect((await post("/account/workspaces/new", { name: "Privat" })).headers.get("Location")).toBe("/account/workspaces/22");
  expect((await post("/account/workspaces/22/projects/new", { name: "Neues Projekt" })).headers.get("Location")).toBe("/account/workspaces/22");
  await post("/account/workspaces/22/iam/members/44/role", { role: "55:3" });
  await post("/account/projects/33/iam/members/new", { principal: "44", role: "reader" });
  expect((await post("/account/workspaces/22/transfers/new", { destinationKind: "organization", destinationId: "15" })).headers.get("Location")).toBe("/account/transfers");
  expect((await post("/account/projects/33/iam/transfers/new", { destinationWorkspace: "88" })).headers.get("Location")).toBe("/account/transfers");
  const inbox = await (await open("/account/transfers")).text();
  expect(inbox).toContain('action="/account/transfers/77/accept"');
  expect(inbox).not.toContain('action="/account/transfers/77/cancel"');
  expect((await post("/account/transfers/77/accept", {})).headers.get("Location")).toBe("/account/transfers");
  expect(mutations).toEqual([
    ["POST", api + "/personal-workspace", null],
    ["POST", api + "/organizations/15/invitations", { email: "new@example.test", role: "member" }],
    ["POST", api + "/organization-invitations/accept", { token: secret }],
    ["POST", api + "/organizations/15/workspaces", { name: "Neuer Workspace" }],
    ["POST", api + "/workspaces", { name: "Privat" }],
    ["POST", api + "/workspaces/22/projects", { name: "Neues Projekt" }],
    ["PUT", api + "/workspaces/22/members/44/role", { role: "55", roleRevision: 3 }],
    ["PUT", api + "/projects/33/members/44", { role: "reader" }],
    ["POST", api + "/workspaces/22/transfers", { destinationKind: "organization", destinationId: "15" }],
    ["POST", api + "/projects/33/transfers", { destinationWorkspace: "88" }],
    ["POST", api + "/transfers/77/accept", null],
  ]);
});

test("policy editor sends its ETag and rejects stale or cross-origin form submissions", async () => {
  const { accountManagement } = await import("./account-management.js");
  const origin = "https://console.example";
  const home = new URL("/account/projects/123/iam-policies", origin);
  const allow = { etag: "projects-123-allow-2", bindings: [] };
  const writes: unknown[] = [];
  const core = async (path: string, method = "GET", data?: object) => {
    if (method === "PUT") {
      writes.push({ path, data });
      return Response.json(allow);
    }
    if (path.endsWith("iam-options")) return Response.json({
      roles: [{ id: "project.deployer", title: "Deployer", permissions: ["apps.deploy"] }],
      permissions: ["apps.deploy"],
      grantablePermissions: ["apps.deploy"],
    });
    if (path.endsWith("iam-deny-policy")) return Response.json({ etag: "projects-123-deny-0", bindings: [] });
    if (path.endsWith("iam-inherited-policies") || path.endsWith("iam-roles")) return Response.json([]);
    return Response.json(allow);
  };
  const expired = () => new Response(null, { status: 401 });
  const html = await accountManagement(new Request(home), home, origin, core, expired);
  expect(await html.text()).toContain("projects-123-allow-2");

  const action = new URL(home + "/allow/add");
  const submit = (etag: string, requestOrigin: string) => accountManagement(new Request(action, {
    method: "POST",
    headers: { origin: requestOrigin },
    body: new URLSearchParams({ etag, principal: "124", grant: "project.deployer" }),
  }), action, origin, core, expired);

  expect((await submit("projects-123-allow-2", "https://other.example")).status).toBe(403);
  expect((await submit("projects-123-allow-1", origin)).status).toBe(409);
  expect(writes).toEqual([]);
  expect((await submit(allow.etag, origin)).status).toBe(303);
  expect(writes).toEqual([{ path: "/v1/account/projects/123/iam-policy", data: {
    etag: allow.etag, bindings: [{ principal: "124", grant: "project.deployer", expiresAt: undefined }],
  } }]);
});

test.each(["reject", 500, 503])("account overview survives an unavailable customer setup (%p)", async failure => {
  const { accountManagement } = await import("./account-management.js");
  const origin = "https://console.example";
  const home = new URL("/account", origin);
  const core = (path: string) => {
    if (path.endsWith("/customer-setup")) {
      return failure === "reject" ? Promise.reject(new TypeError("connection refused"))
        : Promise.resolve(new Response(null, { status: failure as number }));
    }
    if (path.includes("/organizations")) return Promise.resolve(new Response(null, { status: 404 }));
    return Promise.resolve(Response.json({ items: [] }));
  };
  const page = await accountManagement(new Request(home), home, origin, core, () => new Response(null, { status: 401 }));
  expect(page.status).toBe(200);
  expect(await page.text()).not.toContain("Einrichtung starten");
});

test("account settings use the account session and save strictly validated browser preferences", async () => {
  const config: ConsoleConfig = {
    origin: "https://console.example", issuer: "https://login.example", coreOrigin: "https://core.example",
    clientId: "product", scopes: "openid", accounts: { clientId: "account", scopes: "openid profile email" },
    bind: "127.0.0.1", port: 3000, key: Buffer.alloc(32),
  };
  const path = "/account/settings";
  const url = config.origin + path;
  const session = sealCookie(config, "__Host-spitzli-account-session", { accessToken: "account" }, now() + 60).split(";")[0]!;
  const app = createConsole(config, async (endpoint, init) => {
    if (endpoint !== config.issuer + "/oidc/v1/userinfo" || init?.redirect !== "error" ||
      new Headers(init.headers).get("authorization") !== "Bearer account") return new Response(null, { status: 401 });
    return Response.json({ name: "Lea <Test>", email: "lea@example.org" });
  });
  const get = (preferences = "") => new Request(url, { headers: { cookie: session + "; " + preferences } });
  const post = (body: string, origin = config.origin) => new Request(url, {
    method: "POST", headers: { origin, cookie: session }, body: new URLSearchParams(body),
  });
  expect((await app(new Request(url))).headers.get("location")).toBe("/account/sign-in");
  const html = await (await app(get("spitzli-theme=constructor; spitzli-locale=fr"))).text();
  expect(html).toContain('href="/account/settings" aria-current="page"');
  expect(html).toContain('action="/logout"');
  expect(html).toContain("Lea &lt;Test&gt; · lea@example.org");
  expect(html).toContain('href="https://login.example/ui/console/users/me?id=security"');
  expect(html).toContain('href="https://login.example/ui/v2/login/accounts"');
  expect(html).not.toContain("data-spitzli-theme");
  expect(html).toContain('value="system" checked');
  expect(html).toContain('value="auto" checked');
  expect((await app(post("theme=dark&locale=en", "https://other.example"))).status).toBe(403);
  for (const body of ["theme=dark&locale=fr", "theme=constructor&locale=de", "theme=dark&theme=light&locale=en", "theme=system"]) {
    const invalid = await app(post(body));
    expect(invalid.status).toBe(400);
    expect(invalid.headers.has("set-cookie")).toBe(false);
  }
  const saved = await app(post("theme=dark&locale=en"));
  expect(saved.status).toBe(303);
  expect(saved.headers.get("location")).toBe(path);
  const cookies = saved.headers.getSetCookie();
  for (const pair of ["spitzli-theme=dark", "spitzli-locale=en"]) {
    expect(cookies).toContain(pair + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=31536000");
  }
  const selected = await (await app(get(cookies.map(c => c.split(";")[0]).join("; ")))).text();
  expect(selected).toContain('data-spitzli-theme="dark"');
  expect(selected).toContain('value="dark" checked');
  expect(selected).toContain('value="en" checked');
  const forced = createConsole({ ...config, branding: { productName: "Example", colorScheme: "light" } },
    async () => new Response(null, { status: 503 }));
  const light = await (await forced(get("spitzli-theme=dark"))).text();
  expect(light).toContain('data-spitzli-theme="light"');
  expect(light).toContain('value="light" checked');
  expect(light).not.toMatch(/value="(dark|system)"/);
  expect((await forced(post("theme=dark&locale=de"))).status).toBe(400);
});
