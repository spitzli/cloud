import { escaping as e, fail, go, page } from "../console/view.js";
import { gettext } from "./stripe-gettext.js";

type ObjectMap = Record<string, unknown>;
type Call = (path: string, value?: object) => Promise<Response>;
type Profile = { account: string; connected: boolean };
const fields = ["revision", "account", "credentials", "connect", "customers", "offers", "catalog", "portal_return_url", "portal_configuration"];
const catalog = ["success_url", "cancel_url", "invoice_countries", "buyer_kinds"];
const offer = [...catalog, "id", "revision", "environment", "stripe_account", "stripe_price", "stripe_product",
  "unit_amount", "tax_code", "currency", "sale_mode", "ui_mode"];

function object(value: unknown): value is ObjectMap {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function exact(value: unknown, names: string[]): value is ObjectMap {
  return object(value) && Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k));
}
function text(value: unknown): value is string {
  return typeof value === "string" && !/(?:sk|rk|pk)_(?:test|live)_|whsec_|_secret_|bearer\s|[\x00-\x1f]|[a-f0-9]{64}/i.test(value);
}
const account = (value: unknown) => text(value) && /^acct_[A-Za-z0-9_]+$/.test(value);
const alias = (value: unknown): value is string => text(value) && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const positive = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
function url(value: unknown, callback = false) {
  if (!text(value)) return false;
  try {
    const u = new URL(value);
    return (u.protocol === "https:" || (callback && u.protocol === "http:" && u.hostname === "127.0.0.1"))
      && !u.username && !u.password && !u.hash && !/(?:checkout|billing)\.stripe\.com$/i.test(u.hostname)
      && ![...u.searchParams].some(([key, val]) => /token|secret|session_id|password|key|auth|code/i.test(key) || !text(val));
  } catch { return false; }
}

function validMarket(m: ObjectMap) {
  return url(m.success_url) && url(m.cancel_url)
    && Array.isArray(m.invoice_countries) && m.invoice_countries.every(v => text(v) && /^[A-Z]{2}$/.test(v))
    && Array.isArray(m.buyer_kinds) && m.buyer_kinds.every(v => v === "consumer" || v === "business");
}

// The remote contract advertises the field list. Never compile remote schemas
// as code or display arbitrary additions to a configuration object.
function valid(data: unknown, profiles: Record<string, Profile>): data is ObjectMap {
  if (!exact(data, fields) || !positive(data.revision) || !account(data.account)
    || !alias(data.credentials) || !Object.hasOwn(profiles, data.credentials)) return false;
  const profile = profiles[data.credentials]!;
  if (profile.account !== data.account || profile.connected !== (data.connect !== null)) return false;
  if (data.connect !== null && !(exact(data.connect, ["client_id", "redirect_uri"])
     && text(data.connect.client_id) && /^ca_[\w]+$/.test(data.connect.client_id) && url(data.connect.redirect_uri, true))) return false;
  if (data.catalog !== null && !(exact(data.catalog, catalog) && validMarket(data.catalog))) return false;
  return url(data.portal_return_url) && (data.portal_configuration === null ||
    (text(data.portal_configuration) && /^bpc_\w+$/.test(data.portal_configuration)))
    && object(data.customers) && Object.entries(data.customers).every(([key, value]) =>
      text(key) && /^[\w.-]{1,128}$/.test(key) && text(value) && /^cus_\w+$/.test(value))
    && Array.isArray(data.offers) && data.offers.every(o => exact(o, offer) && validMarket(o)
      && text(o.id) && /^[\w.-]{1,128}$/.test(o.id) && positive(o.revision) && o.environment === "test"
      && o.stripe_account === data.account && text(o.stripe_price) && /^price_\w+$/.test(o.stripe_price)
      && text(o.stripe_product) && /^prod_\w+$/.test(o.stripe_product) && positive(o.unit_amount)
      && text(o.tax_code) && /^txcd_\w+$/.test(o.tax_code) && text(o.currency) && /^[a-z]{3}$/.test(o.currency)
      && (o.sale_mode === "direct" || o.sale_mode === "managed_payments") && (o.ui_mode === "hosted" || o.ui_mode === "elements"));
}

async function load(call: Call, sets: unknown) {
  if (!object(sets)) return;
  const profiles: Record<string, Profile> = Object.create(null);
  for (const [name, value] of Object.entries(sets)) {
    if (!alias(name) || !exact(value, ["account", "connected"]) || !account(value.account) || typeof value.connected !== "boolean") return;
    profiles[name] = {account:String(value.account), connected:value.connected};
  }
  const description = await call("describe");
  if (!description.ok) return;
  const doc: unknown = await description.json();
  if (!object(doc) || doc.version !== 1 || doc.environment !== "test" || !object(doc.actions)
    || !object(doc.actions.configuration_replace) || !exact(doc.actions.configuration_replace.properties, fields)) return;
  const response = await call("configuration");
  if (!response.ok) return;
  const current: unknown = await response.json();
  if (valid(current, profiles)) return {current, profiles};
}

export async function configurationPanel(call: Call, sets: unknown, path: string, csrf: string) {
  if (sets === undefined) return "";
  const data = await load(call, sets).catch(() => undefined);
  if (!data) return `<section><p role="alert">${gettext("Stripe configuration is unavailable or has an unsupported format.")}</p></section>`;
  const { current, profiles } = data;
  return `<section><h2>${gettext("Stripe configuration")}</h2>
    <p>${gettext("Configuration revision")} ${current.revision}</p>
    <details><summary>${gettext("Edit configuration")}</summary>
    <p>${gettext("Select a server-side credential alias in credentials. Each alias fixes the account and connection type. Never enter secret keys or file paths.")}</p>
    <ul>${Object.entries(profiles).map(([name,p]) => `<li><code>${e(name)}</code> · ${e(p.account)} · ${p.connected ? "Stripe Connect" : gettext("Direct API key")}</li>`).join("")}</ul>
    <p>${gettext("Replace the entire configuration. Keep existing offer revisions unchanged and disconnect OAuth before switching accounts.")}</p>
    <form method="post" action="${path}">
      <input type="hidden" name="csrf" value="${e(csrf)}">
      <input type="hidden" name="revision" value="${current.revision}">
      <label>${gettext("Configuration JSON")}<textarea spellcheck="false" name="configuration" rows="22" required>${e(JSON.stringify(current,null,2))}</textarea></label>
      <label><input type="checkbox" name="confirm" value="configuration" required>${gettext("Replace all Stripe settings and customer mappings for this installation.")}</label>
      <button type="submit" name="action" value="configuration">${gettext("Save configuration")}</button>
    </form></details></section>`;
}

export async function replaceConfiguration(call: Call, form: FormData, path: string) {
  const field = (key:string) => form.getAll(key).length === 1 ? form.get(key) : undefined;
  const raw = field("configuration"), revision = field("revision");
  if (field("confirm") !== "configuration" || typeof raw !== "string" || typeof revision !== "string") return fail(400);
  const issue = (status: number, message:string) => page(gettext("Stripe configuration"),
    `<section><p role="alert">${e(message)}</p><a href="${path}">${gettext("Review configuration")}</a></section>`, status);
  const rejected = () => issue(422, gettext("Check the Stripe account, alias, URLs, offers and customer mappings."));
  const conflict = () => issue(409, gettext("Configuration changed or conflicts with an existing binding. Reload before editing."));
  const unavailable = () => issue(503, gettext("Stripe did not confirm the configuration. Check the current revision before retrying."));
  let next: unknown;
  try { next = JSON.parse(raw); } catch { return rejected(); }
  const status = await call("status");
  if (!status.ok) return unavailable();
  const data = await load(call, (await status.json() as ObjectMap).credential_sets);
  if (!data) return unavailable();
  if (!valid(next, data.profiles)) return rejected();
  if (String(next.revision) !== revision || data.current.revision !== next.revision) return conflict();
  const response = await call("configuration", next);
  if (response.status === 409) return conflict();
  if (!response.ok) return response.status >= 500 ? unavailable() : rejected();
  const saved: unknown = await response.json();
  if (!valid(saved, data.profiles) || saved.revision !== Number(revision)+1) return unavailable();
  return go(path);
}
