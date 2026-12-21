import { credentialPanel, stripeBootstrap, stripeSettingsPath } from "./stripe-bootstrap.js";
import { configurationPanel, replaceConfiguration } from "./stripe-configuration.js";
import { gettext } from "./stripe-gettext.js";
import { clearCookie, now, openCookie, sameSecret, sealCookie, type ConsoleConfig, type Fetch } from "../console/auth.js";
import { formatNumber, operatorCan } from "../console/i18n.js";
import { confirmation, escaping as e, fail, go, page } from "../console/view.js";
import { catalog, createProduct } from "./stripe-products.js";
import { tokenFile } from "./update-controller.js";

export const stripePath = "/plugins/stripe/connect";
export const stripeCallback = stripePath + "/oauth/callback";
const cookie = "stripe_connect_browser";
const parent = () => ({ copy:true as const, parent: { href: "/plugins", label: gettext("Back to plugins") } });
type Session = { accessToken: string; csrf: string };
type Pending = { browser: string; state: string; csrf: string; expires: number };
type Status = {
  credential_sets?: unknown; catalog_enabled?: boolean; environment: string; account: string; connect: boolean; authorized: boolean;
  offers: unknown[]; customer_count: number;
  settings: { checkout_enabled: boolean; portal_enabled: boolean; revision: number };
};

function render(data: Status, csrf: string, notice: string | null, products: string) {
  const settings = data.settings;
  if (data.environment !== "test" || typeof data.account !== "string" || !/^acct_[a-zA-Z0-9]+$/.test(data.account)
    || typeof data.connect !== "boolean" || typeof data.authorized !== "boolean" || !Array.isArray(data.offers)
    || !Number.isSafeInteger(data.customer_count) || data.customer_count < 0
    || typeof settings.checkout_enabled !== "boolean" || typeof settings.portal_enabled !== "boolean"
    || !Number.isSafeInteger(settings.revision) || settings.revision < 0) throw new Error("Invalid Stripe status");
  const form = (action: string, label: string, fields = "") =>
    `<form method="post" action="${stripePath}"><input type="hidden" name="csrf" value="${e(csrf)}">
      ${fields}<button type="submit" name="action" value="${action}">${e(label)}</button></form>`;
  const current = !data.connect ? gettext("Direct API key") : data.authorized ? gettext("Connected") : gettext("Disconnected");
  const action = !operatorCan("operator.stripe.credentials") || !data.connect ? "" : data.authorized
    ? confirmation(gettext("Disconnect"), gettext("Stripe Connect will revoke access to this test account. Checkout and the customer portal will become unavailable."), form("disconnect", gettext("Revoke access"),
      '<input type="hidden" name="confirm" value="revoke">'))
    : form("connect", gettext("Connect Stripe"));
  const message = notice === "conflict" ? gettext("Configuration has changed. Check the current values before saving.") : notice === "failed" ? gettext("Stripe could not confirm the change. Check the connection status and try again.") : "";
  return page(gettext("Stripe sandbox"), `
    ${message ? `<p role="alert">${message}</p>` : ""}
    <section><p>${gettext("These settings apply to the entire installation. All payments use test mode.")}</p><dl>
      <dt>${gettext("Stripe account")}</dt><dd><code>${e(data.account)}</code></dd>
      <dt>Stripe Connect</dt><dd>${current}</dd>
      <dt>${gettext("Offer revisions")}</dt><dd>${formatNumber(data.offers.length)}</dd>
      <dt>${gettext("Mapped customers")}</dt><dd>${formatNumber(data.customer_count)}</dd>
    </dl>${action}</section>
    ${operatorCan("operator.stripe.write")?`<section><h2>${gettext("Plugin settings")}</h2>
      ${notice === "saved" ? `<p role="status">${gettext("Stripe settings saved.")}</p>` : ""}
      ${form("settings", gettext("Save settings"), `
        <input type="hidden" name="revision" value="${settings.revision}">
        <label><input type="checkbox" name="checkout" value="on"${settings.checkout_enabled ? " checked" : ""}>${gettext("Enable Checkout")}</label>
        <label><input type="checkbox" name="portal" value="on"${settings.portal_enabled ? " checked" : ""}>${gettext("Enable customer portal")}</label>`)}
    </section>`:""}${products}`, 200, parent());
}

export async function stripePanel(config: ConsoleConfig, fetcher: Fetch, request: Request, session: Session, form?: FormData) {
  const plugin = config.stripePlugin;
  if (!plugin) return fail(404);
  // A sealed browser session alone does not establish current operator permissions.
  const verified = await fetcher(config.coreOrigin + (config.operatorIam?"/v1/operator/me":"/v1/operator/saas"), {
    headers: { authorization: `Bearer ${session.accessToken}` }, redirect: "error", signal: AbortSignal.timeout(6000),
  });
  if (!verified.ok || (await verified.json() as { namedStaff: boolean }).namedStaff !== true) return fail(403);
  const local = new URL(request.url);
  const callback = (config.basePath ?? "") + stripeCallback;
  const clear = clearCookie(cookie, callback);
  const options = () => ({ redirect: "error" as const, signal: AbortSignal.timeout(15_000) });
  try {
    if (local.pathname === stripeCallback) {
      // Only a callback for this operator session can consume the plugin's pending state.
      const pending = openCookie<Pending>(config, request, cookie);
      const params = local.searchParams;
      const code = params.get("code"), error = params.get("error");
      if (!pending || !sameSecret(pending.csrf, session.csrf) || !sameSecret(pending.state, params.get("state") ?? "")
        || ["state", "code", "error"].some(k => params.getAll(k).length > 1)
        || (code === null) === (error === null) || local.search.length > 4096) return go(stripePath + "?notice=failed");
      const query = new URLSearchParams({ state: pending.state, ...(code !== null ? { code } : { error: error! }) });
      const response = await fetcher(plugin.origin + "/oauth/callback?" + query.toString(), {
        ...options(), headers: { cookie: cookie + "=" + pending.browser },
      });
      return go(response.ok && code ? stripePath : stripePath + "?notice=failed", clear);
    }
    const token = await tokenFile(plugin.tokenFile);
    const call = (path: string, body?: object) => fetcher(plugin.origin + "/billing/" + path, {
      ...options(), method: path === "configuration" && body ? "PUT" :
        !body && ["status","products","configuration","describe"].includes(path) ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const action = form?.get("action");
    if (config.stripeLive && (local.pathname === stripeSettingsPath || (typeof action === "string" && action.startsWith("stripe-")))) {
      return await stripeBootstrap({config,request,session,fetcher,call,form,path:stripePath,callback});
    }
    if (!form) {
      const response = await call("status");
      if (!response.ok) throw new Error("Missing Stripe status");
      const data = await response.json() as Status, notice = local.searchParams.get("notice");
      const manageCredentials=operatorCan("operator.stripe.write") && operatorCan("operator.stripe.credentials");
      if("configured" in data && data.configured===false && !manageCredentials){
        return page("Stripe",`<section><h2>${gettext("Setup required")}</h2><p>${gettext("Test mode")}</p></section>`,200,parent());
      }
      const credentials = manageCredentials && config.stripeLive ? credentialPanel(config, session.csrf, stripePath, callback, data, notice) : "";
      if ("configured" in data && data.configured===false && data.environment==="test") {
        if (credentials) return page("Stripe", credentials, 200, parent());
        return page(gettext("Stripe sandbox"),`<section class="bill-plan"><div class="bill-line"><h2>Stripe</h2>
          <span class="bill-state">${gettext("Setup required")}</span></div>
          <p class="notice">${gettext("Test payments are off. No Stripe account is connected.")}</p>
          <div class="bill-step"><b>1</b><div><strong>${gettext("Prepare a sandbox profile")}</strong><p>${gettext("Mount a test API key and a webhook signing secret on the payment service. Never paste secrets into the portal.")}</p></div></div>
          <div class="bill-step"><b>2</b><div><strong>${gettext("Choose your connection")}</strong><p>${gettext("Use a direct account for Managed Payments. For Connect, register this callback URL in Stripe.")}</p>
          <code>${e(config.origin+callback)}</code></div></div>
          <div class="bill-step"><b>3</b><div><strong>${gettext("Verify the connection")}</strong><p>${gettext("After the profile is installed, reload this page to connect Stripe and enable the checkout or customer portal.")}</p></div></div>
          <nav><a class="sz-button" data-variant="primary" href="${stripePath}">${gettext("Check connection")}</a>
          <a href="/plugins/billing/manage">${gettext("Billing")}</a></nav></section>`,200,parent());
      }
      const products = operatorCan("operator.stripe.write") ? await catalog(call, data, stripePath, session.csrf, notice):"";
      const configuration = manageCredentials ? await configurationPanel(call, data.credential_sets, stripePath, session.csrf):"";
      return render(data, session.csrf, notice, credentials + products + configuration);
    }
    if (form.getAll("action").length !== 1) return fail(400);
    switch (form.get("action")) {
      case "configuration": return await replaceConfiguration(call, form, stripePath);
      case "product": return await createProduct(call, stripePath, session.csrf, form);
      case "settings": {
        const revision = form.get("revision");
        if (typeof revision !== "string" || !/^(0|[1-9][0-9]*)$/.test(revision) || !Number.isSafeInteger(Number(revision))
          || form.getAll("revision").length !== 1 || ["checkout", "portal"].some(k =>
            form.getAll(k).length > 1 || (form.has(k) && form.get(k) !== "on"))) return fail(400);
        const result = await call("settings", {
          revision: Number(revision), checkout_enabled: form.has("checkout"), portal_enabled: form.has("portal"),
        });
        return go(stripePath + "?notice=" + (result.status === 204 ? "saved" : result.status === 409 ? "conflict" : "failed"));
      }
      case "disconnect": {
        if (form.get("confirm") !== "revoke") return fail(400);
        return go((await call("disconnect")).status === 204 ? stripePath : stripePath + "?notice=failed", clear);
      }
      case "connect": {
        const response = await call("connect");
        if (!response.ok) return go(stripePath + "?notice=failed");
        const destination = new URL((await response.json() as { url: string }).url);
        const cookies = response.headers.getSetCookie();
        const browser = cookies.length === 1 && /^stripe_connect_browser=([a-f0-9]{64});/.exec(cookies[0]!)?.[1];
        const state = destination.searchParams.get("state");
        if (!browser || !state || !/^[a-f0-9]{64}$/.test(state)
          || destination.origin !== "https://connect.stripe.com" || destination.pathname !== "/oauth/authorize"
          || destination.username || destination.password || destination.hash
          || destination.searchParams.getAll("redirect_uri").length !== 1
          || destination.searchParams.get("redirect_uri") !== config.origin + callback) return fail(503);
        // Keep form-action 'self'. The cross-origin navigation is a link, never a form redirect.
        const next = page(gettext("Connect Stripe"), `<section><p>${gettext("Approve read and write access at Stripe within ten minutes.")}</p>
          <a rel="noreferrer" href="${e(destination.href)}">${gettext("Continue to Stripe")}</a></section>`, 200, parent());
        next.headers.set("set-cookie", sealCookie(config, cookie, { browser, state, csrf: session.csrf }, now() + 600, callback));
        return next;
      }
      default: return fail(400);
    }
  } catch {
    if (local.pathname === stripeCallback) return go(stripePath + "?notice=failed", clear);
    return page(gettext("Stripe sandbox"), `<p role="alert">${gettext("The Stripe plugin is unavailable.")}</p>`, 503, parent());
  }
}
