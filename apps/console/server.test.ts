import { expect, test } from "bun:test";
import { challenge, type ConsoleConfig, type Fetch } from "./auth.js";
import { createConsole } from "./server.js";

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
  const authorize = `${config.issuer}/oauth/v2/authorize`;
  const tokenEndpoint = `${config.issuer}/oauth/v2/token`;
  const state = "a".repeat(43);
  let stateSession = "";
  let loginChallenge = "";
  let exchanges = 0;
  let linked = false;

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
    if (url === corePath) return Response.json({ name: "<test fixture>" });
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
    if (url === `${corePath}/builds/3`) return Response.json({ state: "BUILD_STATE_DEPLOYMENT_QUEUED", commit: "a".repeat(40) });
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
