import { gettext } from "./stripe-gettext.js";
import { randomBytes } from "node:crypto";
import { locale } from "../console/i18n.js";
import { escaping as e, fail, go, page } from "../console/view.js";

type Product = {
  id: string; name: string; unit_amount: number; tax_code: string;
  sale_mode: "direct" | "managed_payments"; checkout_ui: "hosted" | "elements";
  currency: "eur"; stripe_price: string; revision: number;
};
type Draft = Omit<Product, "id" | "currency" | "stripe_price" | "revision"> & { attempt_key: string };
type Call = (path: string, body?: object) => Promise<Response>;
type Status = { catalog_enabled?: boolean; connect: boolean; authorized: boolean };
const fields = ["name", "amount", "tax_code", "sale_mode", "checkout_ui", "attempt_key"] as const;
const price = (cents: number) => new Intl.NumberFormat(locale(), { style: "currency", currency: "EUR" }).format(cents / 100);
const sale = (value: string) => value === "direct" ? gettext("Direct sale") : gettext("Managed Payments (MoR)");
const checkout = (value: string) => value === "hosted" ? gettext("Hosted by Stripe") : "Stripe Elements";

function product(value: unknown): value is Product {
  const item = value as Product | null;
  return !!item && typeof item.name === "string" && typeof item.id === "string" && typeof item.tax_code === "string"
    && typeof item.stripe_price === "string" && Number.isSafeInteger(item.revision) && item.currency === "eur"
    && Number.isSafeInteger(item.unit_amount) && item.unit_amount >= 50 && item.unit_amount <= 99_999_999
    && ["direct", "managed_payments"].includes(item.sale_mode) && ["hosted", "elements"].includes(item.checkout_ui);
}

function list(products: Product[]) {
  if (!products.length) return `<p class="notice">${gettext("No products yet.")}</p>`;
  return `<div class="table-scroll" tabindex="0"><table><thead><tr>
    <th scope="col">${gettext("Product name")}</th><th scope="col">${gettext("Monthly price in EUR")}</th>
    <th scope="col">${gettext("Sales model")}</th><th scope="col">${gettext("Checkout experience")}</th>
    <th scope="col">${gettext("Stripe tax code")}</th></tr></thead><tbody>
    ${products.map(p => `<tr><th scope="row">${e(p.name)}<br><code>${e(p.id)}</code> · r${p.revision}</th>
      <td>${price(p.unit_amount)}<br><code>${e(p.stripe_price)}</code></td>
      <td>${sale(p.sale_mode)}</td><td>${checkout(p.checkout_ui)}</td><td><code>${e(p.tax_code)}</code></td></tr>`).join("")}
    </tbody></table></div>`;
}

function form(path: string, csrf: string, connect: boolean, previous?: FormData) {
  const value = (key: string) => e(String(previous?.get(key) ?? ""));
  return `<form method="post" action="${path}">
    <input type="hidden" name="csrf" value="${e(csrf)}">
    <input type="hidden" name="attempt_key" value="${previous ? value("attempt_key") : randomBytes(16).toString("hex")}">
    <p>${gettext("This creates a test product with a monthly price. No subscription will be started.")}</p>
    <label>${gettext("Product name")}<input name="name" required value="${value("name")}"></label>
    <label>${gettext("Monthly price in EUR")}<input name="amount" required inputmode="decimal" maxlength="9"
      pattern="[0-9]{1,6}([.,][0-9]{1,2})?" aria-describedby="price-help" value="${value("amount")}"></label>
    <p id="price-help" class="notice">${gettext("Enter 0.50 to 999,999.99 EUR without thousands separators.")}</p>
    <label>${gettext("Stripe tax code")}<input name="tax_code" spellcheck="false" required pattern="txcd_[0-9]{8}"
      aria-describedby="tax-help" value="${value("tax_code")}"></label>
    <p id="tax-help" class="notice">${gettext("Find the matching product category at Stripe and enter its code, starting with txcd_ followed by eight digits.")}</p>
    <label>${gettext("Sales model")}<select name="sale_mode" aria-describedby="sale-help">
      <option value="direct">${gettext("Direct sale")}</option>
      ${connect ? "" : `<option value="managed_payments"${value("sale_mode") === "managed_payments" ? " selected" : ""}>${gettext("Managed Payments (MoR)")}</option>`}
    </select></label>
    <label>${gettext("Checkout experience")}<select name="checkout_ui" aria-describedby="sale-help">
      <option value="hosted">${gettext("Hosted by Stripe")}</option>
      <option value="elements"${value("checkout_ui") === "elements" ? " selected" : ""}>Stripe Elements</option>
    </select></label>
    <p id="sale-help" class="notice">${connect ? gettext("Only direct sales are available here with Stripe Connect.") : gettext("Managed Payments requires hosted Checkout without Stripe Connect here. Stripe determines account eligibility.")}</p>
    <button type="submit" name="action" value="product">${gettext("Create product")}</button></form>`;
}

export async function catalog(call: Call, status: Status, path: string, csrf: string, notice: string | null) {
  if (status.catalog_enabled !== true) return "";
  const heading = `<h2>${gettext("Products")}</h2>`;
  try {
    const response = await call("products");
    const result = response.ok && await response.json() as { products: unknown[] };
    if (!result || !Array.isArray(result.products) || !result.products.every(product)) throw new Error("Missing products");
    return `<section id="products">${heading}
      ${notice === "created" ? `<p role="status">${gettext("Test product and monthly price saved.")}</p>` : ""}
      ${list(result.products)}
      ${status.authorized ? `<details><summary>${gettext("Create product")}</summary>${form(path, csrf, status.connect)}</details>`
        : `<p>${gettext("Connect the Stripe account before creating products.")}</p>`}</section>`;
  } catch {
    return `<section>${heading}<p role="alert">${gettext("The product catalog could not be loaded.")}</p></section>`;
  }
}

// Parse prices as decimal digits. Do not round a floating-point amount into cents.
function parse(values: FormData): Draft | undefined {
  const name = String(values.get("name")).trim();
  const tax = String(values.get("tax_code")).trim();
  const amount = String(values.get("amount")).trim();
  const match = /^([0-9]{1,6})(?:[.,]([0-9]{1,2}))?$/.exec(amount);
  const cents = match && Number(match[1] + (match[2] ?? "").padEnd(2, "0"));
  const mode = values.get("sale_mode"), ui = values.get("checkout_ui");
  if (!name || [...name].length > 100 || /\p{Cc}/u.test(name) || !tax || !/^txcd_[0-9]{8}$/.test(tax)
    || !cents || cents < 50 || cents > 99_999_999 || (mode !== "direct" && mode !== "managed_payments")
    || (ui !== "elements" && ui !== "hosted")) return;
  return { name, tax_code: tax, unit_amount: cents, sale_mode: mode, checkout_ui: ui, attempt_key: String(values.get("attempt_key")) };
}

export async function createProduct(call: Call, path: string, csrf: string, values: FormData) {
  if (fields.some(k => values.getAll(k).length !== 1 || typeof values.get(k) !== "string")
    || !/^[a-f0-9]{32}$/.test(String(values.get("attempt_key")))) return fail(400);
  const draft = parse(values);
  const error = (code: number, message: string, content = "") => {
    const response = page(gettext("Create product"),
      `<section><p role="alert">${message}</p>${content}<a href="${path}#products">${gettext("Check product catalog")}</a></section>`,
      code, { parent: { href: path, label: gettext("Stripe sandbox") } });
    // The default no-referrer error policy also strips Origin from same-origin retry posts.
    if (content) response.headers.set("Referrer-Policy", "same-origin");
    return response;
  };
  try {
    const check = await call("status");
    if (!check.ok) throw new Error("Status unavailable");
    const status = await check.json() as Status & { environment: string };
    if (status.catalog_enabled !== true || status.authorized !== true || status.environment !== "test"
      || typeof status.connect !== "boolean") return fail(403);
    const correct = (code: number) => error(code, code === 422 ? gettext("This combination is unavailable. Check the sales model and Checkout experience.") : gettext("Check the product name, monthly price and tax code."),
      form(path, csrf, status.connect, values));
    if (!draft) return correct(400);
    if (draft.sale_mode === "managed_payments" && (status.connect || draft.checkout_ui !== "hosted")) return correct(422);
    const response = await call("products", draft);
    if (response.status === 409) return error(409, gettext("This request is already in use. Check the catalog before creating another product."));
    if (response.status === 400 || response.status === 422) return correct(response.status);
    if (response.status === 200) {
      const row = await response.json();
      if (product(row) && row.name === draft.name && row.unit_amount === draft.unit_amount && row.tax_code === draft.tax_code
        && row.sale_mode === draft.sale_mode && row.checkout_ui === draft.checkout_ui) return go(path + "?notice=created#products");
    }
  } catch {
    // The plugin may already have created a Stripe product before a timeout.
  }
  if (!draft) return fail(400);
  return error(503, gettext("Product creation is unconfirmed. Retry this request with the same details. Starting a new request could create a second product."), `<p>${e(draft.name)} · ${price(draft.unit_amount)} · ${e(draft.tax_code)}
    · ${sale(draft.sale_mode)} · ${checkout(draft.checkout_ui)}</p>
    <form method="post" action="${path}"><input type="hidden" name="csrf" value="${e(csrf)}">
      ${fields.map(key => `<input type="hidden" name="${key}" value="${e(String(values.get(key)))}">`).join("")}
      <button type="submit" name="action" value="product">${gettext("Retry this request")}</button></form>`);
}
