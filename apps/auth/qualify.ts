import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { Pool } from "pg";
import { chromium } from "playwright";
import { qualifyCore } from "./qualify-core";
import { clients } from "./config";

const databaseURL = process.env.AUTH_TEST_DATABASE;
assert(databaseURL, "Run ./qualify.sh for an isolated PostgreSQL database");
const pool = new Pool({ connectionString: databaseURL });
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 503 }) });
const settings = { databaseURL, port: server.port!, authOrigin: server.url.origin,
  consoleOrigin: "https://console.example.test", secret: randomBytes(32).toString("hex"), openRegistration: false };
const issuer = settings.authOrigin + "/api/auth";
await server.stop(true);
const inbox = process.env.AUTH_TEST_INBOX;
assert(inbox);
const env: Record<string, string | undefined> = { ...process.env, SPITZLI_AUTH_ORIGIN: settings.authOrigin, SPITZLI_AUTH_CONSOLE_ORIGIN: settings.consoleOrigin,
  SPITZLI_AUTH_PORT: String(settings.port), SPITZLI_AUTH_LOCAL_HTTP: "true", SPITZLI_AUTH_MAIL_FROM: "auth@example.test" };
const cli = (...args: string[]) => Bun.spawn([process.execPath, "server.ts", ...args], { env, stderr: "inherit", stdout: "ignore" });
async function codeFromInbox(expectedAddress: string) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const list = await (await fetch(inbox + "/api/v1/messages")).json();
    const latest = list.messages.find((entry: { To: { Address: string }[] }) => entry.To.some(to => to.Address === expectedAddress));
    if (latest) {
      const message = await (await fetch(inbox + "/api/v1/message/" + latest.ID)).json();
      assert.equal(message.To[0].Address, expectedAddress);
      const otp = message.Text.match(/\b([0-9]{8})\b/)?.[1];
      assert(otp);
      return otp as string;
    }
    await Bun.sleep(100);
  }
  throw new Error("No sign-in code arrived over SMTP");
}
const email = "customer@example.test";
const fixtureClients = clients(settings);
const [product, account] = fixtureClients;
assert(product && account);
const random = () => randomBytes(32).toString("base64url");
function post(path: string, body: Record<string, string>, origin = settings.authOrigin) {
  return fetch(issuer + path, { method: "POST", headers: { origin, accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body) });
}
function authorization(client: typeof product & {}, verifier: string, state: string) {
  const authorize = new URL(issuer + "/oauth2/authorize");
  authorize.search = new URLSearchParams({ client_id: client.id, response_type: "code", redirect_uri: client.callback,
    scope: "openid email profile", state, code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url") }).toString();
  return authorize;
}
function exchange(client: typeof product & {}, code: string, verifier: string) {
  return fetch(issuer + "/oauth2/token", { method: "POST", body: new URLSearchParams({
    grant_type: "authorization_code", client_id: client.id, redirect_uri: client.callback, code, code_verifier: verifier,
  }) });
}

let child;
let browser;
try {
  assert.equal(await cli("migrate").exited, 0);
  assert.equal(await cli("migrate").exited, 0);
  child = cli("serve");
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error("Issuer failed to start");
    if (await fetch(settings.authOrigin + "/readyz").then(reply => reply.ok, () => false)) break;
    await Bun.sleep(100);
  }
  const discovery = await (await fetch(issuer + "/.well-known/openid-configuration")).json();
  assert.deepEqual(discovery.token_endpoint_auth_methods_supported, ["none"]);
  assert.equal(discovery.registration_endpoint, undefined);
  assert.equal(discovery.introspection_endpoint, undefined);
  assert.equal(discovery.issuer, issuer);
  assert.equal(discovery.authorization_endpoint, issuer + "/oauth2/authorize");
  assert.equal(discovery.userinfo_endpoint, issuer + "/oauth2/userinfo");
  assert.deepEqual(discovery.id_token_signing_alg_values_supported, ["RS256"]);
  assert.deepEqual(discovery.grant_types_supported, ["authorization_code"]);
  assert.equal((await fetch(issuer + "/token")).status, 404);
  assert.equal((await post("/oauth2/register", {})).status, 404);
  assert.equal((await post("/email-otp/send-verification-otp", { email, type: "sign-in" }, "https://foreign.example")).status, 403);
  assert.equal((await post("/email-otp/send-verification-otp", { email, type: "sign-in" })).status, 200);
  assert.equal((await (await fetch(inbox + "/api/v1/messages")).json()).total, 0);
  assert.equal((await pool.query('select count(*) from "user"')).rows[0].count, "0");
  assert.equal(await cli("admit", email).exited, 0);
  assert.equal(await cli("admit", email).exited, 0);
  let cookie = "";
  let subject = "";
  const tokensByClient = new Map<string, string>();
  for (const client of fixtureClients) {
    const state = random(), verifier = random();
    const authorize = authorization(client, verifier, state);
    const redirect = await fetch(authorize, { redirect: "manual", headers: cookie ? { cookie } : {} });
    assert.equal(redirect.status, 302);
    let next = new URL(redirect.headers.get("location")!, issuer);
    if (!cookie) {
      assert.equal(next.pathname, "/login");
      browser = await chromium.launch();
      const page = await browser.newPage();
      await page.route(client.callback + "**", route => route.fulfill({ status: 200, body: "Signed in" }));
      await page.goto(next.href);
      await page.getByLabel("Email address").fill(email);
      await page.getByRole("button", { name: "Send sign-in code" }).click();
      await page.getByLabel("Email code").fill(await codeFromInbox(email));
      await Promise.all([page.waitForURL(client.callback + "**"), page.getByRole("button", { name: "Sign in", exact: true }).click()]);
      const session = await page.context().cookies(settings.authOrigin);
      assert(session.some(value => value.httpOnly && value.sameSite === "Lax"));
      cookie = session.map(value => value.name + "=" + value.value).join("; ");
      next = new URL(page.url());
    }
    assert.equal(next.origin + next.pathname, client.callback);
    assert.equal(next.searchParams.get("state"), state);
    const code = next.searchParams.get("code");
    assert(code);
    const tokens = await exchange(client, code, verifier);
    assert.equal(tokens.status, 200);
    const token = (await tokens.json()).access_token;
    tokensByClient.set(client.id, token);
    const [header, payload, signature] = token.split(".");
    const { kid, alg } = JSON.parse(Buffer.from(header, "base64url").toString());
    assert.equal(alg, "RS256");
    const keys = await (await fetch(discovery.jwks_uri)).json();
    const key = keys.keys.find((entry: { kid: string }) => entry.kid === kid);
    assert(key);
    assert(!key.d);
    assert(verify("RSA-SHA256", Buffer.from(header + "." + payload), createPublicKey({ format: "jwk", key }), Buffer.from(signature, "base64url")));
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    assert.equal(claims.iss, issuer);
    assert.equal(claims.azp, client.id);
    assert.deepEqual([...claims.aud].sort(), [client.audience, discovery.userinfo_endpoint].sort());
    assert(claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 301);
    const info = await (await fetch(discovery.userinfo_endpoint, { headers: { authorization: "Bearer " + token } })).json();
    assert.equal(info.sub, claims.sub);
    assert.equal(info.email_verified, true);
    assert.equal(info.email, email);
    if (subject) assert.equal(info.sub, subject);
    subject = info.sub;
    if (client.id === account.id) assert.equal(info["urn:spitzli:auth:account-type"], "customer");
    assert((await exchange(client, code, verifier)).status >= 400, "Authorization code cannot be replayed");
  }
  async function redirectFor(url: URL) {
    const response = await fetch(url, { redirect: "manual", headers: { cookie } });
    return new URL(response.headers.get("location")!, issuer);
  }
  const badResource = authorization(product, random(), random());
  badResource.searchParams.set("resource", account.audience);
  assert.equal((await redirectFor(badResource)).searchParams.get("error"), "invalid_target");
  const noChallenge = authorization(account, random(), random());
  noChallenge.searchParams.delete("code_challenge");
  assert((await redirectFor(noChallenge)).searchParams.get("error"));
  const verifier = random();
  const badVerifier = await redirectFor(authorization(account, verifier, random()));
  assert((await exchange(account, badVerifier.searchParams.get("code")!, random())).status >= 400);
  await qualifyCore(pool, settings, tokensByClient.get(product.id)!, tokensByClient.get(account.id)!);
  child.kill();
  await child.exited;
  env.SPITZLI_AUTH_REGISTRATION = "open";
  child = cli("serve");
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error("Open registration issuer failed to start");
    if (await fetch(settings.authOrigin + "/readyz").then(reply => reply.ok, () => false)) break;
    await Bun.sleep(100);
  }
  const newcomer = "new-customer@example.test";
  assert.equal((await post("/email-otp/send-verification-otp", { email: newcomer, type: "sign-in" })).status, 200);
  const otp = await codeFromInbox(newcomer);
  assert.equal((await pool.query('select count(*) from "user" where email = $1', [newcomer])).rows[0].count, "0");
  assert.equal((await post("/sign-in/email-otp", { email: newcomer, otp })).status, 200);
  assert.equal((await pool.query('select "emailVerified" from "user" where email=$1', [newcomer])).rows[0].emailVerified, true);
  assert((await post("/sign-in/email-otp", { email: newcomer, otp })).status >= 400, "A mailbox code is single-use");
  console.info("Passed PostgreSQL migration, closed and open enrollment, Chromium sign-in with STARTTLS mail, both PKCE clients, RS256/JWKS, isolated audiences, verified UserInfo and rejection checks.");
} finally {
  await browser?.close();
  if (child) { child.kill(); await child.exited; }
  await pool.end();
}
