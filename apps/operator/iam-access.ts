// Inputs are the unmounted request the Operator actually dispatches. Empty
// means deny. Authentication, personal settings and IAM have separate gates.
const providers = /^\/plugins\/(hetzner|cloudflare|dedicated-vm)\/settings(\.json)?$/;
const helper = /^\/plugins\/cloudflare\/(?:zones|test)\.json$/;
const control = /^\/plugins\/control\/[1-9][0-9]{0,18}$/;
const plugin = /^\/plugins\/(?:[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*\.v[1-9][0-9]*\/)?[a-z0-9][a-z0-9_-]{0,63}$/;
const panel = /^\/plugins\/ui\/[a-z][a-z0-9.-]*\/[a-z][a-z0-9.-]*(?:\/context)?$/;
const billing = "/plugins/billing/manage";
const stripe = "/plugins/stripe/connect";
const stripeApi = "/plugins/stripe/settings.json";
const infrastructureKey = "operator.infrastructure.credentials";
const stripeKey = "operator.stripe.credentials";

function field(form: FormData | undefined, key: string) {
  const values = form?.getAll(key);
  return values?.length === 1 && typeof values[0] === "string" ? values[0] : "";
}

function billingPermission(action: string) {
  switch (action) {
    case "policy": return "operator.billing.policy";
    case "describe": case "snapshot": case "quote": case "entitlement": case "invoices": case "audit":
      return "operator.billing.read";
    case "preferences": case "configure": case "register_account": case "publish_offer": case "subscribe":
    case "change_plan": case "cancel": case "add_credit": case "checkout": case "reconcile":
    case "portal": case "record_usage": case "close_period": case "settle_invoice":
      return "operator.billing.write";
    default: return "";
  }
}

// Returns the primary permission. Call operatorRequestPermissions at the
// request boundary to additionally enforce every effect of a combined write.
export function operatorPermission(method: string, path: string, form?: FormData): string {
  if (method === "GET") {
    if (path === "/setup") return "operator.config.read";
    if (path === "/updates") return "operator.updates.manage";
    if (path === "/docs" || /^\/docs\/(?:openapi\.json|scalar\.js|init\.js)$/.test(path)) return "operator.console.read";
    if (path === "/identity") return "operator.identity.read";
    if (path === "/customers") return "operator.customers.read";
    if (path === "/offerings") return "operator.offerings.read";
    if (/^\/instances(?:\/[1-9][0-9]{0,18})?$/.test(path)) return "operator.instances.read";
    if (path === billing) return "operator.billing.read";
    if (path === stripe || path === stripeApi) return "operator.stripe.read";
    // The callback exchanges an authorization code and can bind a new account.
    if (path === stripe + "/oauth/callback") return stripeKey;
    if (providers.test(path) || path === "/plugins/hetzner/server-types.json") return "operator.infrastructure.read";
    if (path === "/plugins" || path === "/plugins/pages.json" || path === "/plugins/bridge.js"
        || plugin.test(path) || panel.test(path) || control.test(path)) return "operator.plugins.read";
    return "";
  }
  if (method !== "POST" && method !== "PUT") return "";
  if (path === stripeApi) return stripeKey;
  if (helper.test(path)) return method === "POST" ? "operator.infrastructure.read" : "";
  const provider = providers.exec(path);
  if (provider) {
    const json = !!provider[2];
    if (json && method === "POST") return provider[1] === "cloudflare" ? "" : "operator.infrastructure.read";
    if (json !== (method === "PUT")) return "";
    const action = json ? "save" : field(form, "action");
    if (action === "test" && provider[1] !== "cloudflare") return "operator.infrastructure.read";
    if (!["save", "rollback", "reset"].includes(action)) return "";
    if (provider[1] !== "dedicated-vm" && (action !== "save" || !form ||
        form.has("rollback") || form.has("reset") || form.has("useDeploymentToken") ||
        form.getAll("token").some(token => token !== ""))) return infrastructureKey;
    return "operator.infrastructure.write";
  }
  if (method !== "POST") return "";
  if (path === "/setup") return "operator.config.write";
  if (path === "/updates") return "operator.updates.manage";
  if (path === "/identity") return "operator.identity.write";
  if (path === "/customers" || /^\/customers\/[1-9][0-9]{0,18}\/retry$/.test(path)) return "operator.customers.invite";
  if (/^\/customers\/[1-9][0-9]{0,18}\/(?:remove|revoke|reconcile)$/.test(path)) return "operator.customers.write";
  if (/^\/offerings(?:\/[1-9][0-9]{0,18}\/(?:edit|revisions(?:\/[1-9][0-9]{0,8}\/activate)?))?$/.test(path)) return "operator.offerings.write";
  if (/^\/instances\/[1-9][0-9]{0,18}\/viewer\/(?:open|grant|revoke)$/.test(path)) return "operator.viewer.access";
  if (/^\/instances\/[1-9][0-9]{0,18}\/secrets\/[a-z][a-z0-9_]{0,62}\/reveal$/.test(path)) return "operator.instances.reveal";
  if (path === billing) return billingPermission(field(form, "action"));
  if (path === stripe) {
    switch (field(form, "action")) {
      case "stripe-test": case "stripe-save": case "stripe-rollback": case "connect":
      case "disconnect": case "configuration": return stripeKey;
      case "settings": case "product": return "operator.stripe.write";
      default: return "";
    }
  }
  if (control.test(path)) {
    switch (field(form, "method")) {
      case "diagnostics": return "operator.plugins.read";
      case "install": case "configure": case "activate": case "disable": case "bind":
      case "upgrade": case "uninstall": case "invoke": return "operator.plugins.write";
      default: return "";
    }
  }
  return plugin.test(path) ? "operator.plugins.write" : "";
}

// Do not consume the request needed by the handler. Enforce the size limit even
// for streamed bodies that omit Content-Length, before parsing any field.
async function boundedBody(request: Request, limit: number) {
  if (Number(request.headers.get("content-length")) > limit) return;
  const reader = request.clone().body?.getReader();
  if (!reader) return;
  const bytes = new Uint8Array(limit);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, length);
      if (length + value.byteLength > limit) {
        void reader.cancel().catch(() => undefined);
        return;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally { reader.releaseLock(); }
}

async function submittedFields(request: Request, path: string) {
  const api = path.endsWith(".json");
  const content = request.headers.get("content-type")?.split(";",1)[0]?.trim().toLowerCase();
  if (content !== (api ? "application/json" : "application/x-www-form-urlencoded")) return;
  const raw = await boundedBody(request, path === stripeApi ? 4096 : providers.test(path) || helper.test(path) ? 32768 : 384 * 1024);
  if (!raw) return;
  if (!api && path !== "/plugins/cloudflare/settings") {
    return new Response(raw, { headers: { "content-type": content } }).formData();
  }
  const fields = new FormData();
  const body = new TextDecoder().decode(raw);
  if (!api) {
    for (const [k,v] of new URLSearchParams(body)) fields.append(k,v);
  } else {
    const data: unknown = JSON.parse(body);
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    // Keep only the presence of credential-affecting fields. The handler
    // remains responsible for schema checks and optimistic concurrency.
    for (const [key,value] of Object.entries(data)) {
      if (key === "token" && value === "") continue;
      if (key === "useDeploymentToken" && value === false) continue;
      if (["token", "useDeploymentToken", "reset", "rollback"].includes(key)) fields.set(key,"yes");
    }
  }
  return fields;
}

export async function operatorRequestPermissions(request: Request): Promise<string[]> {
  const path = new URL(request.url).pathname;
  const method = request.method;
  let form: FormData | undefined;
  if ((method === "POST" || method === "PUT") &&
      (path === stripe || path === stripeApi || path === billing || control.test(path) || providers.test(path) || helper.test(path))) {
    try { form = await submittedFields(request, path); } catch { return []; }
    if (!form) return [];
  }
  const permission = operatorPermission(method, path, form);
  if (!permission) return [];
  if (permission === infrastructureKey) return ["operator.infrastructure.write", permission];
  if (permission === stripeKey && !(method === "POST" && (path === stripeApi || field(form, "action") === "stripe-test"))) {
    return ["operator.stripe.write", permission];
  }
  if (permission === "operator.infrastructure.read" && form && (
    form.getAll("token").some(token => token !== "") || form.has("useDeploymentToken")
  )) return [permission, infrastructureKey];
  return [permission];
}
