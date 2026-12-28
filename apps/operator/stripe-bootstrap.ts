import { t } from "../console/i18n.js";
import { secretField } from "./secret-field.js";
import { setupHelp } from "./setup-help.js";
import { settingsMatch } from "./live-store.js";
import { installedPaths, liveStore, type StorePaths } from "./live-store.js";
import { InvalidSetting, Outdated, values, type Values } from "./provider-settings.js";
import { gettext as tr } from "./stripe-gettext.js";
import { random, sameSecret, type ConsoleConfig, type Fetch } from "../console/auth.js";
import { escaping as e, go, page } from "../console/view.js";

type Profile = {
  revision: number; configured: true; account: string; api_key: string; webhook_secret: string;
  portal_return_url: string; connect: null | { client_id: string; redirect_uri: string };
};
type Bootstrap = { revision: number; configured: false } | Profile;
type Session = { csrf: string; accessToken: string };
type Call = (path: string) => Promise<Response>;
type Context = {
  config: ConsoleConfig; request: Request; session: Session; fetcher: Fetch;
  call: Call; form?: FormData; path: string; callback: string;
};
export const stripeSettingsPath = "/plugins/stripe/settings.json";
const headers = { "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff", Vary: "Cookie, Accept-Language" };
const parent = () => ({ parent: { href: "/plugins", label: tr("Back to plugins") } });
const apiPattern = /^(sk|rk)_test_[A-Za-z0-9_]+$/;
const clientPattern = /^ca_[A-Za-z0-9_]+$/;
const accountPattern = /^acct_[A-Za-z0-9_]+$/;
const signingPattern = /^whsec_[A-Za-z0-9_-]+$/;

function requireText(raw: unknown, pattern: RegExp, limit = 255) {
  if (typeof raw !== "string" || raw.length > limit || !pattern.test(raw)) throw new InvalidSetting();
  return raw;
}
function only(object: Values, keys: string[]) {
  if (Object.keys(object).some(key => !keys.includes(key))) throw new InvalidSetting();
}
function https(raw: unknown) {
  if (typeof raw !== "string") throw new InvalidSetting();
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.hash || url.search || url.username || url.password) throw new InvalidSetting();
  return url;
}
function validate(raw: unknown): Bootstrap {
  const d = values(raw);
  const revision = d.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) throw new InvalidSetting();
  if (d.configured === false) {
    only(d, ["configured", "revision"]);
    return { configured: false, revision };
  }
  only(d, ["configured", "revision", "account", "api_key", "webhook_secret", "portal_return_url", "connect"]);
  if (!revision || d.configured !== true) throw new InvalidSetting();
  const portal = https(d.portal_return_url);
  if (portal.pathname !== "/account") throw new InvalidSetting();
  let connect: Profile["connect"] = null;
  if (d.connect !== null) {
    const c = values(d.connect);
    only(c, ["client_id", "redirect_uri"]);
    const redirect = https(c.redirect_uri);
    if (redirect.origin !== portal.origin || !redirect.pathname.endsWith("/plugins/stripe/connect/oauth/callback")) throw new InvalidSetting();
    connect = { client_id: requireText(c.client_id, clientPattern), redirect_uri: redirect.href };
  }
  return {
    revision, configured: true, account: requireText(d.account, accountPattern),
    api_key: requireText(d.api_key, apiPattern), webhook_secret: requireText(d.webhook_secret, signingPattern, 512),
    portal_return_url: portal.href, connect,
  };
}
function storage(p: StorePaths) {
  return liveStore(p, "spitzli/stripe-live/v1", validate);
}
export function prepareStripe(p = installedPaths("stripe")) {
  storage(p).prepare(() => ({ revision: 0, configured: false }));
}
function tag(doc: Bootstrap) { return '"stripe-bootstrap-' + doc.revision + '"'; }
function matches(doc: Bootstrap, status: Values) {
  return status.environment === "test" && status.bootstrap_revision === doc.revision && status.configured === doc.configured &&
    (!doc.configured || (status.account === doc.account && status.connect === !!doc.connect));
}
async function acknowledgment(doc: Bootstrap, call: Call) {
  try {
    const response = await call("status");
    if (response.ok && matches(doc, values(await response.json()))) return "confirmed";
  } catch { /* A transport failure leaves the provider outcome unknown. */ }
  return "unknown";
}
function canRestore(doc: Bootstrap, previous?: Bootstrap): previous is Profile {
  return doc.configured && previous?.configured === true && previous.account === doc.account &&
    previous.connect?.client_id === doc.connect?.client_id && previous.connect?.redirect_uri === doc.connect?.redirect_uri &&
    previous.portal_return_url === doc.portal_return_url;
}

export function credentialPanel(config: ConsoleConfig, csrf: string, path: string, callback: string, status: unknown,
  notice: string | null, p = installedPaths("stripe")) {
  const store = storage(p);
  const doc = store.current();
  if (!matches(doc, values(status))) throw new Outdated();
  const hidden = `<input type="hidden" name="csrf" value="${e(csrf)}"><input type="hidden" name="etag" value="${e(tag(doc))}">`;
  const webhook = config.origin + "/webhooks/stripe";
  const address=(id:string,label:string,url:string)=>`<div class="actions stripe-address">
    <label>${label}<input readonly id="${id}" value="${e(url)}" spellcheck="false"></label>
    <button class="secondary" type="button" data-copy="${id}">${t("copy")}</button></div>`;
  const callbackUrl=address("stripe-callback",tr("Connect callback URL"),config.origin+callback);
  return `<section class="stripe-setup"><div class="bill-line"><h2>${tr("Sandbox credentials")}</h2><span class="bill-state">${tr("Test mode")}</span></div>
    ${notice === "credentials-saved" ? `<p role="status">${tr("The Stripe plugin confirmed the new sandbox credentials.")}</p>` : ""}
    <p class="notice">${doc.configured ? tr("Leave a secret blank to keep it. The account and connection type are fixed after setup.") :
      tr("Use a sandbox account. Checkout and customer billing stay off until you enable them separately.")}</p>
    <form method="post" autocomplete="off" action="${e(path)}">${hidden}
      ${doc.configured ? "" : `<label>${tr("Stripe account")}<input name="account" required maxlength="255" placeholder="acct_..." pattern="acct_[A-Za-z0-9_]+"></label>`}
      ${secretField("api_key", tr("Sandbox API key"), "help-key", doc.configured)}
      ${setupHelp("key")}
      ${!doc.configured || doc.connect ? `<details class="stripe-connect"><summary>Stripe Connect · OAuth</summary>
        ${doc.configured ? "" : `<p class="notice">${tr("For a direct account, leave the client ID blank. For Connect, enter the target account ID and use the platform test key. Authorize the account after setup.")}</p>
        <label>${tr("Connect development client ID (optional)")}<input name="client_id" maxlength="255" placeholder="ca_..." pattern="ca_[A-Za-z0-9_]+"></label>`}
        ${setupHelp("connect")}${callbackUrl}</details>` : ""}
      <div class="stripe-webhook">
        ${setupHelp("webhook")}
        ${address("stripe-webhook",tr("Webhook endpoint"),webhook)}
        ${secretField("webhook_secret", tr("Webhook signing secret"), "help-webhook", doc.configured)}
      </div>
      <p class="notice">${tr("The connection test reads the Stripe account only. Webhook delivery requires a signed test event.")}</p>
      <div class="actions">
        <button class="secondary" type="submit" name="action" data-connection-test data-loading="${tr("Testing connection...")}" data-failure="${tr("Request failed. Check the token and try again.")}" value="stripe-test" formnovalidate>${tr("Test connection")}</button>
        <button type="submit" name="action" value="stripe-save">${doc.configured ? tr("Rotate credentials") : tr("Save sandbox profile")}</button>
      </div>
    </form>
    ${canRestore(doc, store.previous()) ? `<form method="post" action="${e(path)}">${hidden}
      <label class="identity-check"><input type="checkbox" required name="confirm" value="restore"> ${tr("Restore the previous sandbox credentials")}</label>
      <button type="submit" class="secondary" name="action" value="stripe-rollback">${tr("Restore credentials")}</button></form>` : ""}
    </section>`;
}
class AccessRejected extends Error {}
async function checkAccount(fetcher: Fetch, key: string, account: string, connected: boolean) {
  const response = await fetcher("https://api.stripe.com/v1/account", {
    method: "GET", headers: { authorization: "Basic " + Buffer.from(key + ":").toString("base64"), accept: "application/json" },
    redirect: "error", signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new AccessRejected();
  const body = values(await response.json());
  const id = requireText(body.id, accountPattern);
  if (body.object !== "account" || body.livemode === true || (connected ? account === id : account !== id)) throw new AccessRejected();
}

// The containing Operator route checks named staff rights on every request.
export async function stripeBootstrap(ctx: Context, p = installedPaths("stripe")) {
  const { config, request, session, fetcher, call, form, path, callback } = ctx;
  const api = new URL(request.url).pathname === stripeSettingsPath;
  const requestId = random();
  const result = (code: number, message: string) => api
    ? Response.json({ [code >= 400 ? "error" : "message"]: message, requestId }, { status: code, headers })
    : page(tr("Stripe sandbox"), `<section><p role="${code >= 400 ? "alert" : "status"}">${e(message)}</p>
      <a href="${e(path)}">${tr("Back to Stripe")}</a></section>`, code, parent());
  if (!config.stripeLive || !config.stripePlugin) return result(404, tr("The Stripe plugin is unavailable."));
  try {
    const store = storage(p);
    const before = store.current();
    const publicView = (doc: Bootstrap) => Response.json({
      environment: "test", revision: doc.revision, configured: doc.configured,
      account: doc.configured ? doc.account : null, client_id: doc.configured ? doc.connect?.client_id ?? null : null,
      rollbackAvailable: canRestore(doc, store.previous()), callback: config.origin + callback,
    }, { headers: { ...headers, ETag: tag(doc), "X-CSRF-Token": session.csrf, "X-Request-Id": requestId } });
    if (api && request.method === "GET") {
      if (await acknowledgment(before, call) !== "confirmed") return result(503, tr("The Stripe plugin is unavailable."));
      return publicView(before);
    }
    if (request.method !== "POST" && !(api && request.method === "PUT")) return result(405, tr("Access denied"));
    if (request.headers.get("origin") !== config.origin) return result(403, tr("Access denied"));
    let data: Values;
    let match: string;
    let action: string;
    if (api) {
      if (!sameSecret(request.headers.get("x-csrf-token") ?? "", session.csrf)) return result(403, tr("Access denied"));
      if (request.headers.get("content-type")?.split(";",1)[0]?.trim() !== "application/json") throw new InvalidSetting();
      const raw = await request.arrayBuffer();
      if (raw.byteLength > 4096) throw new InvalidSetting();
      data = values(JSON.parse(new TextDecoder().decode(raw)));
      only(data, ["account", "api_key", "webhook_secret", "client_id", "rollback"]);
      if (data.rollback !== undefined && (data.rollback !== true || Object.keys(data).length !== 1 || request.method !== "PUT")) throw new InvalidSetting();
      action = request.method === "POST" ? "stripe-test" : data.rollback ? "stripe-rollback" : "stripe-save";
      match = settingsMatch(request);
    } else {
      const csrf = form?.get("csrf");
      if (!form || typeof csrf !== "string" || !sameSecret(csrf, session.csrf)) return result(403, tr("Access denied"));
      if ([...form.keys()].some(k => form.getAll(k).length !== 1)) throw new InvalidSetting();
      data = Object.fromEntries(form);
      only(data, ["action", "csrf", "etag", "account", "api_key", "webhook_secret", "client_id", "confirm"]);
      action = requireText(data.action, /^stripe-(test|save|rollback)$/);
      match = requireText(data.etag, /^"stripe-bootstrap-[0-9]+"$/);
      if (action === "stripe-rollback" && data.confirm !== "restore") throw new InvalidSetting();
    }
    if (action !== "stripe-test" && match !== tag(before)) throw new Outdated();
    const get = (field: string) => {
      const value = data[field];
      if (value === undefined) return "";
      if (typeof value !== "string") throw new InvalidSetting();
      return value.trim();
    };
    const previous = action === "stripe-rollback" ? store.previous() : undefined;
    if (action === "stripe-rollback" && !canRestore(before, previous)) throw new InvalidSetting();
    const source = previous?.configured ? previous : before.configured ? before : undefined;
    if (source && (data.account !== undefined || data.client_id !== undefined)) throw new InvalidSetting();
    const account = source?.account ?? requireText(get("account"), accountPattern);
    const client = source?.connect?.client_id ?? get("client_id");
    if (client) requireText(client, clientPattern);
    const key = requireText((!previous && get("api_key")) || source?.api_key, apiPattern);
    const secret = (!previous && get("webhook_secret")) || source?.webhook_secret;
    if (action !== "stripe-test") requireText(secret, signingPattern, 512);
    if (action === "stripe-save" && before.configured && before.api_key === key && before.webhook_secret === secret) throw new InvalidSetting();
    await checkAccount(fetcher, key, account, !!client);
    if (action === "stripe-test") return result(200, client ? tr("Platform key verified. Connect consent is still required for the target account.") : tr("Sandbox account verified. No changes were saved."));
    const next = validate({
      configured: true, revision: before.revision + 1, account, api_key: key, webhook_secret: secret,
      portal_return_url: source?.portal_return_url ?? config.origin + "/account",
      connect: client ? {client_id:client, redirect_uri: source?.connect?.redirect_uri ?? config.origin + callback} : null,
    });
    store.commit(before.revision, next);
    // A lost response can mean a successful reload. Never replay a lower
    // revision into a provider that may already have activated this revision.
    if (await acknowledgment(next, call) !== "confirmed" && await acknowledgment(next, call) !== "confirmed") {
      // A 503 may be returned by the DB-backed status after activation.
      // Even on an error, the runtime will never accept a lower revision.
      const restored = store.commit(next.revision, { ...before, revision: next.revision + 1 }, false);
      if (await acknowledgment(restored, call) === "confirmed") {
        return result(503, tr("The Stripe plugin did not confirm this change. The previous credentials were restored."));
      }
      return result(503, tr("Stripe did not confirm the configuration. Check the current revision before retrying."));
    }
    console.info(JSON.stringify({event:"stripe_sandbox_credentials", requestId, revision:next.revision, action}));
    return api ? publicView(next) : go(path + "?notice=credentials-saved");
  } catch (error) {
    if (error instanceof Outdated) return result(412, tr("Settings changed. Reload before saving."));
    if (error instanceof InvalidSetting || error instanceof SyntaxError) return result(400, tr("Check the sandbox account ID, test key and webhook signing secret."));
    if (error instanceof AccessRejected) return result(422, tr("Stripe could not verify the sandbox account and test key."));
    return result(503, tr("The Stripe plugin is unavailable."));
  }
}
