import { randomBytes } from "node:crypto";
import type { ConsoleConfig, Fetch } from "./auth.js";
import { locale } from "./i18n.js";
import { escaping as e, fail, id, page, resourceTable } from "./view.js";
import { gettext } from "../operator/stripe-gettext.js";
import { tokenFile } from "./service-token.js";
import type { Organization } from "./account-view.js";

type Plan = { id:string; name:string; status:string; end?:number; trial_until?:number; cancel_at?:number;
  currency:string; amount:number|null; interval:string; limits:Record<string,number>; checkout:boolean; portal:boolean };
type Invoice = { name:string; start:number; end:number; due:number; settled:boolean; amount:number; currency:string };
type Summary = {subscriptions:Plan[]; invoices:Invoice[]};

function money(amount:number, currency:string) {
  if (!Number.isSafeInteger(amount) || !/^[a-z]{3}$/.test(currency)) throw new Error("Invalid price");
  const format = new Intl.NumberFormat(locale(), {style:"currency",currency});
  return format.format(amount / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
}
const day = (s:number) => new Intl.DateTimeFormat(locale(), {dateStyle:"medium",timeZone:"UTC"}).format(s*1000);

function planCard(p:Plan,path:string) {
  const states: Record<string,string> = {active:gettext("Active"), trial:gettext("Trial"), unconfirmed:gettext("Pending payment"),
    expired:gettext("Expired"), cancelled:gettext("Cancelled"), suspended:gettext("Suspended"),
    past_due:gettext("Past due"), disabled:gettext("Disabled")};
  const action = (name:string, label:string) => `<form method="post" action="${path}">
    <input type="hidden" name="operation_id" value="${randomBytes(16).toString("hex")}">
    <input type="hidden" name="subscription" value="${e(p.id)}">
    <button name="action" value="${name}" type="submit">${label}</button></form>`;
  const due = p.cancel_at ? gettext("Ends on") : p.status==="trial" ? gettext("Trial ends") : gettext("Period ends");
  const end = p.cancel_at || (p.status==="trial" ? p.trial_until : p.end);
  const interval = p.interval==="month"?gettext("Monthly"):p.interval==="year"?gettext("Yearly"):gettext("One-time");
  return `<section class="bill-plan"><div class="bill-line"><h2>${e(p.name)}</h2>
    <span class="bill-state" data-on="${p.status==="active" || p.status==="trial"}">${e(Object.hasOwn(states,p.status)?states[p.status]!:p.status)}</span></div>
    <div class="bill-facts"><div><small>${gettext("Billing cycle")}</small><strong>${interval}${p.amount===null?"":" · "+money(p.amount,p.currency)}</strong></div>
    ${end?`<div><small>${due}</small><strong>${day(end)}</strong></div>`:""}
    ${Object.entries(p.limits).map(([k,v])=>`<div><small>${e(k)}</small><strong>${e(String(v))}</strong></div>`).join("")}</div>
    <div class="actions">${p.checkout?action("checkout",gettext("Open test checkout")):""}${p.portal?action("portal",gettext("Manage payment details")):""}</div></section>`;
}
export async function customerBilling(config:NonNullable<ConsoleConfig["customerBilling"]>,fetcher:Fetch,org:Organization,form?:FormData) {
  if (org.role!=="owner" || !id(org.id)) return fail(403,true);
  const path="/account/organizations/"+org.id+"/billing";
  const parent={href:"/account/organizations/"+org.id,label:org.name};
  const title=gettext("Billing");
  try {
    const headers={authorization:"Bearer "+await tokenFile(config.tokenFile),"content-type":"application/json"};
    const base=config.origin+"/v1/customer/organizations/"+org.id;
    if(form){
      const action=form.get("action"), subscription=form.get("subscription"), operation_id=form.get("operation_id");
      if((action!=="checkout" && action!=="portal") || typeof subscription!=="string" || !id(subscription) ||
         typeof operation_id!=="string" || !/^[a-f0-9]{32}$/.test(operation_id) ||
         ["action","subscription","operation_id"].some(k=>form.getAll(k).length!==1)) return fail(400,true);
      const r=await fetcher(base+"/"+action,{method:"POST",headers,redirect:"error",signal:AbortSignal.timeout(65000),body:JSON.stringify({subscription,operation_id})});
      if(!r.ok) throw new Error("Session unavailable");
      const link=new URL((await r.json() as {url:string}).url);
      const expected=action==="portal"?"https://billing.stripe.com":"https://checkout.stripe.com";
      if(link.origin!==expected || link.username || link.password) return fail(503,true);
      return page(title,`<section><h2>${gettext("Continue securely")}</h2><p>${gettext("This private link is for your session only.")}</p>
        <a class="sz-button" data-variant="primary" rel="noreferrer" href="${e(link.href)}">${gettext("Continue to Stripe")}</a></section>`,200,{parent:{href:path,label:title}});
    }
    const r=await fetcher(base,{headers,redirect:"error",signal:AbortSignal.timeout(6000)});
    if(!r.ok)throw new Error("Billing unavailable");
    const {subscriptions,invoices}=await r.json() as Summary;
    return page(title,`<p class="notice">${e(org.name)}</p>
      ${subscriptions.length?subscriptions.map(p=>planCard(p,path)).join(""):`<section><h2>${gettext("No plan assigned")}</h2><p>${gettext("Your subscription will appear here once a plan is assigned to this organization.")}</p></section>`}
      <section><h2>${gettext("Billing history")}</h2>${invoices.length?resourceTable(
        [gettext("Plan"),gettext("Period"),gettext("Amount"),gettext("Payment")],
        invoices.map(i=>[e(i.name),day(i.start)+" – "+day(i.end),money(i.amount,i.currency),i.settled?gettext("Paid"):gettext("Due")+" "+day(i.due)])
      ):`<p class="notice">${gettext("No billing records yet.")}</p>`}</section>`,200,{parent});
  } catch {
    return page(title,`<section><p role="alert">${gettext("Billing is temporarily unavailable. Check your subscription before retrying.")}</p>
      <a href="${path}">${gettext("Refresh billing")}</a></section>`,503,{parent});
  }
}
