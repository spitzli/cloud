import { test, expect } from "bun:test";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import { Billing, Entitlements, Metering, Invoicing, type Response } from "@spitzli/billing";
import { Payment } from "@spitzli/stripe";
import { business } from "./business.js";

function fixture(scenario="populated") {
  const handlers = business(scenario);
  const transport = createRouterTransport(router => {
    router.service(Billing, handlers.Billing);
    router.service(Payment, handlers.Payment);
    router.service(Metering, handlers.Metering);
    router.service(Invoicing, handlers.Invoicing);
    router.service(Entitlements, handlers.Entitlements);
  });
  return {
    billing:createClient(Billing,transport), payment:createClient(Payment,transport),
    meter:createClient(Metering,transport), invoice:createClient(Invoicing,transport),
    access:createClient(Entitlements,transport),
  };
}
const input = (data:unknown = {}) => ({inputJson:new TextEncoder().encode(JSON.stringify(data))});
const write = (revision:number, data:unknown, op=revision) =>
  input({data,expected_revision:revision,operation_id:"sandbox_operation_"+op});
const decode = async (call: Promise<Response>):Promise<unknown> =>
  JSON.parse(new TextDecoder().decode((await call).resultJson)) as unknown;
const error = async (call: Promise<Response>) => call.catch((e:unknown)=>e);

test("billing validates the exported schemas, isolates ledgers and handles retries", async()=>{
  const {billing} = fixture("unconfigured");
  const description = await decode(billing.describe(input()));
  expect(description).toMatchObject({version:1,available_providers:["stripe"],actions:{quote:{type:"object"}}});
  expect(await decode(billing.snapshot(input()))).toMatchObject({revision:0,result:{settings:null,accounts:{}}});
  const settings = {enabled:true,providers:["stripe"],invoice_terms_days:14,grace_days:3};
  expect(await error(billing.configure(write(0,{...settings,unexpected:true})))).toMatchObject({code:Code.InvalidArgument});
  expect(await error(billing.snapshot({inputJson:new Uint8Array([0xff])}))).toMatchObject({code:Code.InvalidArgument});
  expect(await error(billing.configure(write(0,{...settings,providers:["real-provider"]})))).toMatchObject({code:Code.InvalidArgument});
  const configure = write(0,settings);
  const result = await decode(billing.configure(configure));
  expect(result).toEqual({revision:1,result:settings});
  expect(await decode(billing.configure(configure))).toEqual(result);
  const reordered = {grace_days:3,invoice_terms_days:14,enabled:true,providers:["stripe"]};
  expect(await decode(billing.configure(write(0,reordered)))).toEqual(result);
  expect(await error(billing.configure(write(0,{...settings,enabled:false})))).toMatchObject({code:Code.FailedPrecondition});
  expect(await error(billing.configure(write(0,settings,50)))).toMatchObject({code:Code.FailedPrecondition});
  expect(await decode(fixture("unconfigured").billing.snapshot(input()))).toMatchObject({revision:0});
  expect(await decode(billing.audit(input()))).toMatchObject({revision:1,result:[{action:"configure"}]});
});

test("recorded usage and credits feed the next invoice and settlement", async()=>{
  const {billing, meter, invoice} = fixture();
  const subscription="33";
  const tariff={offer:"standard",revision:1};
  expect(await decode(billing.quote(input({tariff,usage:{metrics:{storage:[3,7]}}})))).toMatchObject({revision:1,result:{total:1220}});
  await meter.recordUsage(write(1,{subscription,metric:"storage",units:10,observed_at:Math.floor(Date.now()/1000)}));
  await billing.addCredit(write(2,{account:"10001",amount:220,reference:"credit001"}));
  expect(await decode(invoice.closePeriod(write(3,{subscription})))).toMatchObject({
    revision:4,result:{id:"33-2",quote:{credit_used:220,total:1000,currency:"eur"}},
  });
  const settlement = {invoice:"33-2",amount:1000,currency:"eur",reference:"paid001"};
  expect(await error(invoice.settleInvoice(write(4,{...settlement,amount:1})))).toMatchObject({code:Code.FailedPrecondition});
  await invoice.settleInvoice(write(4,settlement));
  expect(await decode(invoice.invoices(input()))).toMatchObject({revision:5,result:{"33-2":{receipt:"paid001"}}});
});

test("two independent billing scenarios surface entitlement and payment states",async()=>{
  const past = fixture("past-due");
  expect(await decode(past.access.entitlement(input({subscription:"33"})))).toMatchObject({result:{status:"past_due",eligible:true}});
  const remote={subscription:"34"};
  const failed=fixture("payment-failed");
  expect(await error(failed.payment.checkout(write(1,remote)))).toMatchObject({code:Code.Unavailable});
  expect(await decode(failed.payment.reconcile(write(1,remote)))).toMatchObject({result:{status:"unconfirmed",eligible:false}});
  expect(await decode(past.payment.checkout(write(1,remote)))).toMatchObject({result:{url:"https://example.invalid/checkout_34_1"}});
  expect(await decode(past.payment.portal(write(2,remote)))).toMatchObject({result:{url:"https://example.invalid/portal_34_2"}});
  expect(await decode(past.payment.reconcile(write(3,remote)))).toMatchObject({revision:4,result:{status:"active",eligible:true}});
  expect(await decode(past.billing.snapshot(input()))).toMatchObject({revision:4,result:{subscriptions:{"34":{payment:{status:"active"}}}}});
});

test("create a local monthly tariff, enroll, schedule a change and cancel",async()=>{
  const {billing,invoice,access} = fixture("empty");
  const account="9223372036854775807";
  await billing.registerAccount(write(1,{id:account,scope:"project",scope_id:"42",currency:"eur",country:"DE",buyer_kind:"business"}));
  await billing.publishOffer(write(2,{
    id:"vm",revision:1,name:"VM",limits:{apps:4},trial_days:0,
    plan:{version:1,currency:"eur",interval:"month",charges:[{type:"seats",unit_amount:500}]},
  }));
  const tariff={offer:"vm",revision:1};
  const subject={subscription:"35"};
  await billing.subscribe(write(3,{id:"35",account,tariff,seats:2}));
  await billing.changePlan(write(4,{...subject,tariff,seats:3}));
  expect(await decode(invoice.closePeriod(write(5,subject)))).toMatchObject({result:{quote:{total:1000}}});
  expect(await decode(billing.snapshot(input()))).toMatchObject({result:{subscriptions:{"35":{seats:3}}}});
  await billing.cancel(write(6,subject));
  await invoice.closePeriod(write(7,subject));
  expect(await decode(access.entitlement(input(subject)))).toMatchObject({result:{account,status:"cancelled",eligible:false}});
});
