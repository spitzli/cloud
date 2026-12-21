import * as validators from "./validators.js";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import type { Billing, Entitlements, Invoicing, Metering, Request } from "@spitzli/billing";
import type { Payment } from "@spitzli/stripe";
import contract from "@spitzli/billing/requests.json" with { type: "json" };

type Action = keyof typeof contract.actions;
type Settings = { enabled: boolean; providers: string[]; invoice_terms_days: number; grace_days: number; suspended_accounts?: string[] };
type Account = { id: string; scope: string; scope_id: string; currency: string; country: string; buyer_kind: string };
type Selection = { offer: string; revision: number };
type Charge = { type: string; amount: number; metric: string; aggregation: string; unit_amount: number; included?: number };
type Offer = {
  id: string; revision: number; name: string; limits: Record<string, number>; trial_days: number;
  plan: { version: number; currency: string; interval: string; charges: Partial<Charge>[]; discount_bps?: number; discount_amount?: number };
  payment?: { provider: string; offer: string; revision: number } | null;
};
type Enrollment = {id: string; account: string; tariff: Selection; seats: number; coupon?: string};
type Subject = {subscription: string};
type Change = Subject & Pick<Enrollment, "tariff" | "seats">;
type Subscription = Enrollment & {
  start: number; end: number; period: number; closed: boolean; trial_until: number | null;
  next: Change | null; cancel_at: number | null;
  payment: {status: string; attempt_key: string; session_id: string | null; confirmed_until: number | null; provider_subscription: string | null} | null;
};
type Usage = { seats?: number; metrics?: Record<string, number[]>; first_period?: boolean; prepaid?: number; proration?: unknown };
type Invoice = Subject & {id: string; account: string; period: number; start: number; end: number; due: number; grace_end: number;
  receipt: string | null; quote: ReturnType<typeof price>; tariff: Selection};

const utf8 = new TextDecoder("utf-8", {fatal:true});
const encode = (value: unknown) => ({resultJson:new TextEncoder().encode(JSON.stringify(value))});
const fail = (message: string, code = Code.InvalidArgument): never => {throw new ConnectError(message, code)};
const conflict = () => fail("Billing state changed", Code.FailedPrecondition);
const unsupported = () => fail("Unsupported sandbox pricing option", Code.Unimplemented);
const checked = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : fail("Invalid integer amount");
const day = 86400;
const now = () => Math.floor(Date.now()/1000);
const validId = (id: string) => /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;

// Validators are precompiled from the same input schemas exposed by Describe.
function input<T>(action: Action, request: Request): T {
  const validate = validators[action];
  let body: unknown;
  try {
    body = JSON.parse(utf8.decode(request.inputJson), (_, value:unknown) => {
      if (typeof value === "number" && !Number.isSafeInteger(value)) throw new TypeError();
      return value;
    });
  } catch {return fail("Invalid billing JSON")}
  if (!validate(body)) return fail("Invalid billing request");
  return body as T;
}

// A deterministic minor-unit preview for simple tariffs. Leave complex pricing to Rust.
function price({plan}: Offer, usage: Usage) {
  if (usage.proration || plan.discount_bps || plan.discount_amount) return unsupported();
  const lines = plan.charges.map((charge,charge_index) => {
    let units = 1;
    let rate = charge.amount ?? 0;
    if (charge.type === "one_time") units = usage.first_period ? 1 : 0;
    else if (charge.type === "seats" || charge.type === "metered") {
      let measured = usage.seats ?? 0;
      if (charge.type === "metered") {
        if (charge.aggregation !== "sum") return unsupported();
        const samples = usage.metrics && Object.hasOwn(usage.metrics,charge.metric!) ? usage.metrics[charge.metric!]! : [];
        measured = samples.reduce((a,b)=>checked(a+b),0);
      }
      units = Math.max(0, measured - (charge.included ?? 0));
      rate = charge.unit_amount!;
    } else if (charge.type !== "recurring") return unsupported();
    return {charge_index, units, remainder:0, divisor:1, amount:checked(units*rate)};
  });
  const subtotal = lines.reduce((sum,line)=>checked(sum+line.amount),0);
  const prepaid = usage.prepaid ?? 0;
  const credit_used = Math.min(subtotal,prepaid);
  return {currency:plan.currency, subtotal, discount:0, credit_used, credit_remaining:prepaid-credit_used, total:subtotal-credit_used, lines};
}

type Services = {
  Billing: ServiceImpl<typeof Billing>; Payment: ServiceImpl<typeof Payment>; Metering: ServiceImpl<typeof Metering>;
  Invoicing: ServiceImpl<typeof Invoicing>; Entitlements: ServiceImpl<typeof Entitlements>;
};

/** One local ledger per sandbox, shared by its Billing and Payment services. */
export function business(scenario: string): Services {
  const initialized = scenario !== "unconfigured";
  const populated = initialized && scenario !== "empty";
  let revision = initialized ? 1 : 0;
  let settings: Settings | null = initialized ? {enabled:true,providers:["stripe"],invoice_terms_days:14,grace_days:3} : null;
  const accounts = new Map<string, Account>();
  const offers = new Map<string, Offer>();
  const subscriptions = new Map<string, Subscription>();
  const balances = new Map<string, number>();
  const invoices = new Map<string, Invoice>();
  const receipts = new Set<string>();
  const readings = new Map<string, Record<string,number[]>>();
  const audit: {action: string; actor:string; request_id:string; operation_id:string; revision:number; created_at:number}[] = [];
  const operations = new Map<string, {body:string; result: ReturnType<typeof encode>}>();
  const tariff = (t:Selection) => offers.get(t.offer+"@"+t.revision) ?? fail("Unknown tariff", Code.NotFound);
  const sub = (id:string) => subscriptions.get(id) ?? fail("Unknown subscription", Code.NotFound);
  const account = (id:string) => accounts.get(id) ?? fail("Unknown account", Code.NotFound);
  const enabled = () => settings?.enabled ? settings : conflict();
  function subscribe(data:Enrollment) {
    const offer = tariff(data.tariff);
    if (account(data.account).currency !== offer.plan.currency || !validId(data.id) || !data.seats) return fail("Invalid enrollment");
    if (subscriptions.has(data.id) || (offer.payment && !enabled().providers.includes(offer.payment.provider))) return conflict();
    if (data.coupon) return unsupported();
    const start = now()+day*offer.trial_days;
    const item:Subscription = {...data,start,end:start+30*day,period:1,closed:false,next:null,cancel_at:null,
      trial_until:offer.trial_days ? start : null,
      payment:offer.payment ? {status:"unconfirmed",attempt_key:"",session_id:null,confirmed_until:null,provider_subscription:null} : null};
    subscriptions.set(data.id,item);
    return item;
  }
  function entitlement({subscription}:Subject) {
    const s = sub(subscription);
    const a = account(s.account);
    const offer = tariff(s.tariff);
    const due = [...invoices.values()].find(i=>i.subscription===s.id && !i.receipt && i.due<=now());
    const valid_until = due?.grace_end ?? (s.payment ? s.payment.confirmed_until : s.end);
    const status = !settings?.enabled ? "disabled" : settings.suspended_accounts?.includes(s.account) ? "suspended" :
      s.closed ? "cancelled" : s.trial_until && s.trial_until>now() ? "trial" :
      s.payment && !s.payment.confirmed_until ? "unconfirmed" : valid_until && valid_until <= now() ? "expired" :
      due ? "past_due" : "active";
    const eligible = ["active","trial","past_due"].includes(status);
    return {subscription,account:a.id,scope:a.scope,scope_id:a.scope_id,offer:offer.id,offer_revision:offer.revision,
      status,valid_until,eligible,limits:eligible ? offer.limits : {}};
  }
  function close({subscription}:Subject) {
    const s = sub(subscription);
    if (s.payment || s.closed || (s.trial_until && s.trial_until > now())) return conflict();
    const cfg = enabled();
    const quote = price(tariff(s.tariff),{seats:s.seats,first_period:s.period===1,metrics:readings.get(s.id),prepaid:balances.get(s.account)});
    // Simulate advancing the calendar without making a UI test wait for a real due date.
    const due = s.end+cfg.invoice_terms_days*day;
    const invoice:Invoice = {id:s.id+"-"+s.period,subscription,account:s.account,tariff:s.tariff,start:s.start,end:s.end,
      period:s.period,quote,due,grace_end:due+cfg.grace_days*day,receipt:null};
    invoices.set(invoice.id,invoice);
    balances.set(s.account,quote.credit_remaining);
    readings.delete(s.id);
    s.period++;
    s.start = s.end;
    s.end += 30*day;
    if (s.cancel_at) s.closed = true;
    if (s.next) {s.tariff=s.next.tariff; s.seats=s.next.seats; s.next=null}
    return invoice;
  }
  if (populated) {
    accounts.set("10001",{id:"10001",scope:"project",scope_id:"42",country:"DE",currency:"eur",buyer_kind:"business"});
    const standard:Offer = {id:"standard",revision:1,name:"Standard",trial_days:0,limits:{apps:3},payment:null,
      plan:{version:1,currency:"eur",interval:"month",charges:[{type:"recurring",amount:1200},{type:"metered",metric:"storage",aggregation:"sum",unit_amount:2}]}};
    offers.set("standard@1",standard);
    offers.set("hosted@1",{...standard,id:"hosted",name:"Hosted",
      plan:{...standard.plan,charges:[{type:"recurring",amount:1200}]}, payment:{provider:"stripe",offer:"hosted",revision:1}});
    const local = subscribe({id:"33",account:"10001",tariff:{offer:"standard",revision:1},seats:1});
    const remote = subscribe({id:"34",account:"10001",tariff:{offer:"hosted",revision:1},seats:1});
    const failed = scenario === "payment-failed";
    remote.payment = {status:failed?"failed":"active",confirmed_until:failed?null:remote.end,attempt_key:"sandbox",session_id:"cs_demo",provider_subscription:"sub_demo"};
    local.start-=30*day;
    local.end-=30*day;
    const invoice = close({subscription:local.id});
    if (scenario === "past-due") {invoice.due=now()-day; invoice.grace_end=now()+2*day}
  }
  function read<T>(action:Action, result:(data:T)=>unknown) {
    return (request:Request) => encode({revision,result:result(input<T>(action,request))});
  }
  function write<T>(action:Action, execute:(data:T)=>unknown) {
    return (request:Request) => {
      const body = input<{expected_revision:number;operation_id:string;data:T}>(action,request);
      const key = body.operation_id;
      if (key.startsWith("scheduled_")) return fail("Reserved operation ID");
      const signature = JSON.stringify([action,body], (_,v:unknown) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))) : v);
      const prior = operations.get(key);
      if (prior) return prior.body === signature ? prior.result : conflict();
      if (body.expected_revision !== revision) return conflict();
      if (!["configure","settle_invoice","cancel","reconcile","portal"].includes(action)) enabled();
      const value = execute(body.data);
      const result = encode({revision:++revision,result:value});
      operations.set(key,{body:signature,result});
      audit.unshift({action,actor:"sandbox",operation_id:key,request_id:"local-"+revision,revision,created_at:now()});
      return result;
    };
  }
  function link(kind:string) {
    return write<Subject>(kind === "checkout" ? "checkout" : "portal",({subscription})=>{
      const s = sub(subscription);
      if (!s.payment || !settings?.providers.includes("stripe") || s.closed) return conflict();
      if (scenario === "payment-failed") return fail("Sandbox payment failed",Code.Unavailable);
      const id = kind+"_"+subscription+"_"+revision;
      if (kind === "checkout") {s.payment.session_id=id; s.payment.status="checkout"}
      return {id,url:"https://example.invalid/"+id};
    });
  }
  return {
    Billing:{
      describe(request) {
        input("describe",request);
        return encode({...contract,available_providers:["stripe"]});
      },
      snapshot:read("snapshot",()=>({settings,accounts:Object.fromEntries(accounts),offers:Object.fromEntries(offers),
        subscriptions:Object.fromEntries(subscriptions),invoices:Object.fromEntries(invoices),balances:Object.fromEntries(balances),
        receipts:[...receipts],trials:[],redemptions:{}})),
      audit:read("audit",()=>audit),
      configure:write<Settings>("configure",data=>{
        if (data.invoice_terms_days>365 || data.grace_days>365 || data.providers.some(p=>p!=="stripe")) return fail("Invalid settings");
        settings = data;
        return settings;
      }),
      registerAccount:write<Account>("register_account",data=>{
        if (!validId(data.id) || !validId(data.scope_id) || !/^[a-z]{3}$/.test(data.currency) || !/^[A-Z]{2}$/.test(data.country)) {
          return fail("Invalid billing account");
        }
        if (accounts.has(data.id)) return conflict();
        accounts.set(data.id,data);
        return data;
      }),
      publishOffer:write<Offer>("publish_offer",offer=>{
        const key = offer.id+"@"+offer.revision;
        if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(offer.id) || !offer.name.trim() || !offer.revision || offer.trial_days>366) return fail("Invalid offer");
        if (offers.has(key) || (offer.revision>1 && !offers.has(offer.id+"@"+(offer.revision-1)))) return conflict();
        if (offer.payment && (offer.payment.provider !== "stripe" || !enabled().providers.includes("stripe") ||
            offer.trial_days || offer.plan.charges.length !== 1 || offer.plan.charges[0]?.type !== "recurring")) return unsupported();
        if (offer.plan.interval !== "month") return unsupported();
        price(offer,{});
        offers.set(key,offer);
        return offer;
      }),
      quote:read<{tariff:Selection;usage:Usage;coupon?:string}>("quote",data=>data.coupon ? unsupported() : price(tariff(data.tariff),data.usage)),
      subscribe:write("subscribe",subscribe),
      cancel:write<Subject>("cancel",({subscription})=>{
        const s = sub(subscription);
        if (s.closed || s.cancel_at) return conflict();
        if (s.trial_until && s.trial_until > now()) s.closed = true;
        s.cancel_at = s.closed ? now() : s.end;
        s.next = null;
        return s;
      }),
      changePlan:write<Change>("change_plan",data=>{
        const s = sub(data.subscription);
        if (s.closed || s.cancel_at || !data.seats || tariff(data.tariff).payment || s.payment) return conflict();
        s.next=data;
        return s;
      }),
      addCredit:write<{account:string;amount:number;reference:string}>("add_credit",data=>{
        account(data.account);
        if (!data.amount || receipts.has(data.reference)) return conflict();
        const balance = checked((balances.get(data.account)??0)+data.amount);
        receipts.add(data.reference);
        balances.set(data.account,balance);
        return {balance};
      }),
    },
    Payment:{
      checkout:link("checkout"),
      portal:link("portal"),
      reconcile:write<Subject>("reconcile",data=>{
        const s = sub(data.subscription);
        if (!s.payment?.session_id) return conflict();
        const failed=scenario==="payment-failed";
        s.payment.confirmed_until=failed?null:s.end;
        s.payment.status=failed?"failed":"active";
        return entitlement(data);
      }),
    },
    Entitlements:{entitlement:read("entitlement",entitlement)},
    Metering:{recordUsage:write<Subject & {metric:string;units:number}>("record_usage",data=>{
      const s = sub(data.subscription);
      if (s.closed || s.payment || !tariff(s.tariff).plan.charges.some(c=>c.metric===data.metric)) return conflict();
      const usage = readings.get(s.id) ?? Object.create(null) as Record<string,number[]>;
      (usage[data.metric] ??= []).push(data.units);
      readings.set(s.id,usage);
      return {recorded:true,period:s.period};
    })},
    Invoicing:{
      invoices:read("invoices",()=>Object.fromEntries(invoices)),
      closePeriod:write("close_period",close),
      settleInvoice:write<{invoice:string;amount:number;currency:string;reference:string}>("settle_invoice",data=>{
        const bill = invoices.get(data.invoice);
        if (!bill) return fail("Unknown invoice",Code.NotFound);
        if (bill.receipt || receipts.has(data.reference) || bill.quote.total!==data.amount || bill.quote.currency!==data.currency) return conflict();
        bill.receipt=data.reference;
        receipts.add(data.reference);
        return bill;
      }),
    },
  };
}
