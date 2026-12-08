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
