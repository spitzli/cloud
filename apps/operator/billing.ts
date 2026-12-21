import { locale, operatorCan } from "../console/i18n.js";
import { randomBytes } from "node:crypto";
import type { ConsoleConfig, Fetch } from "../console/auth.js";
import { escaping as e, fail, go, page } from "../console/view.js";
import { gettext } from "./stripe-gettext.js";

export const billingPath = "/plugins/billing/manage";
type Session = { accessToken: string; csrf: string };
type Data = Record<string, unknown>;
type Policy = { enabled: boolean; installation_id: string; actions: string[]; grants: unknown[] };
const initial: Policy = { enabled: false, installation_id: "", actions: ["describe", "snapshot", "configure"], grants: [] };
const isObject = (value: unknown): value is Data => !!value && typeof value === "object" && !Array.isArray(value);
const actionName = /^[a-z][a-z_]{0,63}$/;
const pretty = (value: unknown) => e(JSON.stringify(value, null, 2));
const parent = () => ({ parent: { href: "/plugins", label: gettext("Back to plugins") } });
const title = () => gettext("Billing");
const readOnly = new Set(["describe", "snapshot", "quote", "entitlement", "invoices", "audit"]);
const hidden = (name: string) => /secret|token|password|credential|authorization|cookie|private.?key|api.?key|session|url|dsn/i.test(name);
const sensitive = (value: string) => /https?:\/\/|(?:sk|rk)_(?:test|live)_|whsec_|bearer\s|_secret_/i.test(value);

// Never print raw API errors or session responses. Scrub provider fields in
// successful read data before rendering. Keep identifiers as decimal strings.
function safe(value: unknown): unknown {
  if (typeof value === "string" && sensitive(value)) return "…";
  if (Array.isArray(value)) return value.map(safe);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !hidden(key) && !sensitive(key))
    .map(([key, item]) => [key, safe(item)]));
}

function parseInput(raw: string): Data | undefined {
  try {
    const input: unknown = JSON.parse(raw, (key, value: unknown) => {
      if (hidden(key) || sensitive(key) || (typeof value === "string" && sensitive(value))
        || (typeof value === "number" && !Number.isSafeInteger(value))) throw new Error();
      return value;
    });
    if (isObject(input)) return input;
  } catch { /* Do not reflect the rejected payload. */ }
}

function problem(status: number, message: string) {
  return page(title(), `<section><p role="alert">${e(message)}</p>
    <a href="${billingPath}">${gettext("Review billing")}</a></section>`, status, parent());
}

function reauthenticate() {
  return page(title(), `<section><p role="alert">${gettext("Sign in again with MFA before changing the billing policy.")}</p>
    <a href="/login?next=${billingPath}">${gettext("Sign in again")}</a></section>`, 403, parent());
}

function formStart(csrf: string, revision: number, method: string) {
  return `<form method="post" action="${billingPath}">
    <input type="hidden" name="csrf" value="${e(csrf)}">
    <input type="hidden" name="policy_revision" value="${revision}">
    <input type="hidden" name="action" value="${e(method)}">`;
}

function dashboard(policy:Policy,revision:number,snapshot:Data|undefined,csrf:string, stripe:boolean, available:string[]=[]) {
  const data = isObject(snapshot?.result) ? snapshot.result : {};
  const cfg = isObject(data.settings) ? data.settings as {enabled?:boolean;invoice_terms_days?:number;grace_days?:number} : undefined;
  const count = (v:unknown) => isObject(v) ? Object.keys(v).length : 0;
  const enabled = policy.enabled && cfg?.enabled===true;
  const numbers = [[gettext("Billing accounts"),data.accounts],[gettext("Plans"),data.offers],
    [gettext("Subscriptions"),data.subscriptions],[gettext("Billing records"),data.invoices]] as const;
  const metric = numbers.map(([label,rows])=>`<div><small>${label}</small><strong>${rows===undefined?"—":count(rows)}</strong></div>`).join("");
  const selected = isObject(data.settings) && Array.isArray(data.settings.providers) ? data.settings.providers : [];
  const providers = available.length && selected.every(name=>available.includes(String(name))) ?
    `<fieldset class="billing-providers"><legend>${gettext("Available providers")}</legend>
      <input type="hidden" name="editProviders" value="yes">
      ${available.map(name=>`<label class="identity-check"><input type="checkbox" name="provider" value="${e(name)}" ${selected.includes(name)?"checked":""}>${e(name==="stripe"?"Stripe":name)}</label>`).join("")}
      <p class="notice">${gettext("Provider access also requires a matching grant. Saving these settings does not start a subscription.")}</p></fieldset>` : "";
  const edit = snapshot && operatorCan("operator.billing.write") && policy.actions.includes("configure") ? `<section class="billing-editor">
    ${formStart(csrf,revision,"preferences")}
    <input type="hidden" name="version" value="${e(String(snapshot.revision))}">
    <div class="billing-row"><div><h2>${gettext("Billing settings")}</h2>
      <p class="notice">${gettext("These settings apply to all billing accounts.")}</p></div>
      <label class="billing-switch"><input type="checkbox" role="switch" name="enabled"${enabled?" checked":""}>${gettext("Enable billing")}</label></div>
    <div class="billing-terms">
      <label>${gettext("Payment term in days")}<input type="number" min="0" max="365" name="terms" required value="${e(String(cfg?.invoice_terms_days??14))}">
        <small>${gettext("Time from invoice issue to payment due date.")}</small></label>
      <label>${gettext("Grace period in days")}<input type="number" min="0" max="365" name="grace" required value="${e(String(cfg?.grace_days??3))}">
        <small>${gettext("Additional time after the payment due date.")}</small></label>
    </div>
    ${providers}
    <div class="billing-footer"><button type="submit">${gettext("Save settings")}</button><button type="reset" class="secondary">${gettext("Discard changes")}</button></div>
    </form></section>`:"";
  return `<section class="billing-overview"><div class="bill-line"><h2>${gettext("Billing overview")}</h2><span class="bill-state" data-on="${enabled}">${enabled?gettext("Enabled"):gettext("Disabled")}</span></div>
    ${snapshot?`<div class="bill-facts">${metric}</div>`:`<p class="notice">${gettext("The current policy does not provide an overview. Check the policy and service availability.")}</p>`}
    </section>${edit}
    ${stripe?`<a class="billing-link" href="/plugins/stripe/connect">${gettext("Stripe sandbox")} <span aria-hidden="true">→</span></a>`:""}`;
}

function history(kind:string, result:unknown) {
  const audit=kind==="audit";
  const values=audit && Array.isArray(result)?result:!audit && isObject(result)?Object.values(result):undefined;
  if(!values) return `<p role="alert">${gettext("Could not load this section.")}</p>`;
  const format=new Intl.DateTimeFormat(locale(),{dateStyle:"medium",...(audit?{timeStyle:"short"}:{}),timeZone:"UTC"});
  const rows=values.filter(isObject).map(row=>{
    const stamp=audit?row.created_at:row.due;
    const when=typeof stamp==="number" && Number.isSafeInteger(stamp) && Math.abs(stamp)<8640000000000?format.format(stamp*1000):"—";
    const action=row.action==="configure"?gettext("Settings updated"):row.action;
    const cells=audit?[action,Number.isSafeInteger(row.revision)?String(row.revision):"—",when]:[row.id,row.account,when];
    return `<tr>${cells.map(v=>`<td>${typeof v==="string" && !sensitive(v)?e(v):"—"}</td>`).join("")}</tr>`;
  });
  const labels=audit?[gettext("Operation"),gettext("Revision"),gettext("Date (UTC)")]:[gettext("Invoice"),gettext("Billing account"),gettext("Due date")];
  return `<section><h2>${audit?gettext("Activity"):gettext("Billing records")}</h2>${rows.length?
    `<div class="billing-table"><table><thead><tr>${labels.map(label=>`<th scope="col">${label}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`:
    `<p class="notice">${audit?gettext("No billing activity yet."):gettext("No invoices yet.")}</p>`}</section>`;
}

const setupActions = [
  "describe", "snapshot", "audit", "configure", "register_account", "publish_offer",
  "quote", "subscribe", "change_plan", "cancel", "record_usage", "add_credit",
  "close_period", "invoices", "settle_invoice", "entitlement",
];

function policyPanel(policy: Policy, revision: number, csrf: string, stripe: boolean) {
  const first = revision === 0 && !!policy.installation_id;
  const policyForm = `<details${!revision && !first ? " open" : ""}>
    <summary>${gettext("Edit policy")}</summary>
    <p>${gettext("Enter the installation ID as a string. Allow describe to load available operations. Core limits each grant to the selected account, scope and offer revision.")}</p>
    ${formStart(csrf, revision, "policy")}
    <label>${gettext("Policy JSON")}<textarea name="input" required rows="14" spellcheck="false">${pretty(policy)}</textarea></label>
    <label><input type="checkbox" required name="confirm" value="policy">${gettext("Apply this policy to the installation. Fresh MFA is required.")}</label>
    <button type="submit">${gettext("Save policy")}</button></form></details>`;
  if (!first) return `<section><div class="bill-line"><h2>${gettext("Installation policy")}</h2>
    <span class="bill-state" data-on="${policy.enabled}">${policy.enabled ? gettext("Policy approved") : gettext("Disabled")}</span></div>
    <p class="notice">${gettext("Policy revision")} ${revision}</p>${policyForm}</section>`;
  return `<section class="bill-plan bill-start"><div class="bill-line">
    <h2>${gettext("Set up billing")}</h2><span class="bill-state">${gettext("Disabled")}</span></div>
    <p>${gettext("Start with account and invoice management. No payment provider or paid subscription is activated by this step.")}</p>
    <div class="bill-step"><b>1</b><div><strong>${gettext("Approve billing administration")}</strong>
      <p>${gettext("Confirm with a recent multi-factor sign-in. You can set up MFA in your account settings.")}</p>
      <a href="/settings">${gettext("Personal security")}</a>
      ${formStart(csrf,revision,"policy")}
      <input type="hidden" name="input" value="${e(JSON.stringify({...policy,enabled:true,actions:setupActions}))}">
      <label class="bill-consent"><input type="checkbox" required name="confirm" value="policy">${gettext("Allow billing administration for this installation using fresh MFA.")}</label>
      <button type="submit">${gettext("Approve administration")}</button></form></div></div>
    <div class="bill-step"><b>2</b><div><strong>${gettext("Set payment terms")}</strong>
      <p>${gettext("After approval, choose the payment term and grace period before enabling billing.")}</p></div></div>
    ${stripe ? `<div class="bill-step"><b>3</b><div><strong>${gettext("Test online payments")}</strong>
      <p>${gettext("Optional. You can manage invoices without connecting Stripe.")}</p>
      <a href="/plugins/stripe/connect">${gettext("Stripe sandbox")} →</a></div></div>` : ""}
    ${policyForm}</section>`;
}

function actionPanel(actions: Data, providers: string[], selected: string, revision: number, csrf: string, snapshot?: Data) {
  const keys = Object.keys(actions);
  if (!keys.length) return "";
  const name = keys.includes(selected) ? selected : keys.includes("snapshot") ? "snapshot" : keys[0]!;
  const write = !readOnly.has(name);
  const settings = isObject(snapshot?.result) && isObject(snapshot.result.settings)
    ? parseInput(JSON.stringify(snapshot.result.settings)) : undefined;
  const data = name === "configure" ? settings ?? {
    enabled: false, providers: [], invoice_terms_days: 14, grace_days: 3, automation: null,
  } : {};
  const initialInput = write ? { operation_id: randomBytes(16).toString("hex"),
    expected_revision: snapshot?.revision ?? null, data } : {};
  return `<section><h2>${gettext("Billing operations")}</h2>
    <p>${gettext("Available providers")} · ${providers.map(e).join(", ") || "—"}</p>
    <form class="actions" method="get" action="${billingPath}">
      <label>${gettext("Operation")}<select name="method">${keys.map(key =>
        `<option value="${key}"${name === key ? " selected" : ""}>${key}</option>`).join("")}</select></label>
      <button type="submit">${gettext("Load schema")}</button></form>
    <details><summary>${gettext("Request schema")} · <code>${name}</code></summary><pre>${pretty(safe(actions[name]))}</pre></details>
    <p class="notice">${gettext("Use integer minor units and string IDs. Never enter access keys or session data.")}</p>
    ${formStart(csrf, revision, name)}
    <label>${gettext("Request JSON")}<textarea name="input" required rows="${write ? 13 : 4}" spellcheck="false">${pretty(initialInput)}</textarea></label>
    ${write ? `<label><input type="checkbox" name="confirm" value="${name}" required>${gettext("Confirm this operation")} · <code>${name}</code></label>
      <p class="notice">${gettext("Keep the operation ID and request unchanged when retrying an unconfirmed write.")}</p>` : ""}
    <button type="submit">${write ? gettext("Run operation") : gettext("Read data")} · ${name}</button></form></section>`;
}

export async function billingPanel(config: ConsoleConfig, fetcher: Fetch, request: Request,
  session: Session, stepUp?: string, form?: FormData) {
  const url = new URL(request.url);
  const call = (action: string, body?: string, extra?: Record<string, string>) =>
    fetcher(config.coreOrigin + "/v1/operator/billing/" + action, {
      method: body === undefined ? "GET" : action === "policy" ? "PUT" : "POST",
      headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json", ...extra },
      body, redirect: "error", signal: AbortSignal.timeout(body === undefined ? 6000 : 70_000),
    });
  const conflict = () => problem(409, gettext("The revision has changed. Check the latest policy and billing data before retrying."));
  const failed = () => problem(503, gettext("Billing did not confirm the request. Check the audit history before retrying a write."));
  try {
    // Core's policy endpoint denies service credentials. Verify the current
    // named staff session on every read and before forwarding any write.
    const response = await call("policy");
    if (response.status === 401 || response.status === 403) return fail(response.status);
    if (!response.ok) return failed();
    const doc = await response.json() as {revision: number; policy: Policy | null};
    const revision = doc.revision;
    const policy = doc.policy ?? { ...initial, installation_id:config.billingInstallation??"" };
    if (!Number.isSafeInteger(revision) || revision < 0 || response.headers.get("etag") !== `"${revision}"`
      || typeof policy.enabled !== "boolean" || !Array.isArray(policy.actions)
      || !policy.actions.every(a => typeof a === "string" && actionName.test(a))
      || !parseInput(JSON.stringify(policy))) return failed();
    const get = (key: string) => form?.getAll(key).length === 1 ? form.get(key) : undefined;
    const method = get("action"), raw = get("input") as string | undefined;
    if (form && get("policy_revision") !== String(revision)) return conflict();
    if(form && method==="preferences"){
      if(!policy.enabled || !["snapshot","configure"].every(a=>policy.actions.includes(a)))return fail(403);
      const current=await call("snapshot","{}");
      if(!current.ok)return failed();
      const doc=await current.json() as Data;
      if(!Number.isSafeInteger(doc.revision)||String(doc.revision)!==get("version")||!isObject(doc.result))return conflict();
      const terms=get("terms"),grace=get("grace");
      if([terms,grace].some(n=>typeof n!=="string"||!/^\d{1,3}$/.test(n)||Number(n)>365))return fail(400);
      const data={...(isObject(doc.result.settings)?doc.result.settings:{providers:[]}),enabled:get("enabled")==="on",
        invoice_terms_days:Number(terms),grace_days:Number(grace)};
      if(form.has("editProviders")){
        if(get("editProviders")!=="yes"||!policy.actions.includes("describe"))return fail(403);
        const description=await call("describe","{}");
        if(!description.ok)return failed();
        const allowed=(await description.json() as Data).available_providers;
        const chosen=form.getAll("provider");
        if(!Array.isArray(allowed)||new Set(chosen).size!==chosen.length||
          chosen.some(name=>typeof name!=="string"||!allowed.includes(name)))return fail(400);
        Object.assign(data,{providers:chosen});
      }
      if(isObject(doc.result.settings) && doc.result.settings.enabled===true && !data.enabled && get("confirm")!=="disable"){
        const fields=["version","terms","grace","editProviders","provider"].flatMap(key=>form.getAll(key).map(value=>
          `<input type="hidden" name="${key}" value="${e(typeof value==="string"?value:"")}">`)).join("");
        return page(title(),`<section class="warning billing-disable"><h2>${gettext("Disable billing?")}</h2>
          <p>${gettext("Disabling billing suspends subscriber access. It does not cancel payment agreements.")}</p>
          ${formStart(session.csrf,revision,"preferences")}${fields}
          <div class="actions"><a class="sz-button" data-variant="secondary" href="${billingPath}">${gettext("Cancel")}</a>
          <button type="submit" name="confirm" value="disable">${gettext("Disable billing")}</button></div></form></section>`,200,parent());
      }
      const saved=await call("configure", JSON.stringify({operation_id:randomBytes(16).toString("hex"),expected_revision:doc.revision,data}));
      return saved.ok?go(billingPath+"?saved=1"):saved.status===409?conflict():failed();
    }
    if (form && (typeof method !== "string" || typeof raw !== "string" || !parseInput(raw)))
      return problem(400, gettext("Enter a JSON object without credentials or unsafe numbers."));
    if (form && method === "policy") {
      if (get("confirm") !== "policy") return fail(400);
      if (!stepUp) return reauthenticate();
      const saved = await call("policy", String(raw), { "if-match": `"${revision}"`, "x-spitzli-step-up": stepUp });
      if (saved.status === 403) return reauthenticate();
      if (saved.status === 412) return conflict();
      return saved.ok ? go(billingPath) : saved.status >= 500 ? failed() : fail(400);
    }
    const actions: Data = Object.create(null) as Data;
    const providers: string[] = [];
    let snapshot: Data | undefined;
    let message = "";
    if (policy.enabled && policy.actions.includes("describe")) {
      const discovery = await call("describe", "{}");
      if (discovery.ok) {
        const description = await discovery.json() as Data;
        if (!isObject(description.actions)) return failed();
        for (const name of policy.actions) {
          if ((readOnly.has(name)||operatorCan("operator.billing.write")) && name !== "policy" && Object.hasOwn(description.actions, name) && isObject(description.actions[name]))
            actions[name] = description.actions[name];
        }
        if (Array.isArray(description.available_providers))
          providers.push(...description.available_providers.filter((p: unknown): p is string => typeof p === "string" && /^[\w.-]{1,128}$/.test(p)));
      } else message = `<p role="alert">${gettext("The billing service is unavailable. The installation policy can still be edited.")}</p>`;
    }
    const selected = url.searchParams.get("method") ?? "";
    if (form && typeof method === "string" && typeof raw === "string") {
      if (!Object.hasOwn(actions, method)) return fail(403);
      const write = !readOnly.has(method);
      if (write && get("confirm") !== method) return fail(400);
      const result = await call(method, raw);
      if (result.status === 409 || result.status === 412) return conflict();
      if (!result.ok) return result.status >= 500 ? failed() : fail(result.status === 403 ? 403 : 400);
      if (write) {
        await result.body?.cancel();
        return go(billingPath + "?method=" + method);
      }
      message = `<section><h2>${gettext("Result")} · ${e(method)}</h2><pre>${pretty(safe(await result.json()))}</pre></section>`;

    }
    const stripe=!!config.stripePlugin && operatorCan("operator.stripe.read");
    const policyView=operatorCan("operator.billing.policy")?policyPanel(policy,revision,session.csrf,stripe):"";
    if(!policy.enabled) return page(title(),policyView||`<section>${gettext("Disabled")}</section>`,200,parent());
    const tabs=[["",gettext("Overview")],...["invoices","audit"].filter(key=>Object.hasOwn(actions,key)).map(key=>
      [key,key==="audit"?gettext("Activity"):gettext("Billing records")]),["advanced",gettext("Advanced")]];
    const tab=form||selected?"advanced":url.searchParams.get("view")??"";
    if(!tabs.some(([key])=>key===tab))return fail(404);
    const nav=`<nav class="billing-tabs" aria-label="${title()}">${tabs.map(([key,label])=>
      `<a href="${billingPath}${key?"?view="+key:""}"${key===tab?' aria-current="page"':""}>${label}</a>`).join("")}</nav>`;
    let body="";
    if(tab==="audit"||tab==="invoices"){
      const result=await call(tab,"{}");
      body=result.ok?history(tab,(await result.json() as Data).result):`<p role="alert">${gettext("Could not load this section.")}</p>`;
    }else{
      if(Object.hasOwn(actions,"snapshot")){
        const current=await call("snapshot","{}");
        if(current.ok)snapshot=await current.json() as Data;
      }
      body=tab==="advanced"?
        '<div class="bill-details" id="operations">'+policyView+message+
        actionPanel(actions,providers,typeof method==="string"?method:selected,revision,session.csrf,snapshot)+"</div>":
        (url.searchParams.get("saved")==="1"?`<p class="billing-saved" role="status">${gettext("Billing settings saved.")}</p>`:"")+message+
        dashboard(policy,revision,snapshot,session.csrf,stripe,providers);
    }
    return page(title(),`<div class="billing-workspace">${nav}${body}</div>`,200,parent());
  } catch { return failed(); }
}
