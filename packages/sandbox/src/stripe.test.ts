import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import { Billing, BuyerKind, CheckoutUi, Payment, SaleMode } from "@spitzli/stripe";
import { createSandbox } from "./index.js";
import { stripe } from "./stripe.js";

function fixture(scenario="populated") {
  return createClient(Billing,createRouterTransport(router=>router.service(Billing,stripe(scenario))));
}
const account = {billingAccount:"10001",attemptKey:"checkout-00000001"};
const purchase = {...account,offer:"hosted",revision:1,invoiceCountry:"DE",buyerKind:BuyerKind.CONSUMER};
const product = {attemptKey:"create-product-0001",name:"Team",unitAmount:1800n,taxCode:"txcd_10000000",
  saleMode:SaleMode.DIRECT,checkoutUi:CheckoutUi.ELEMENTS};

test("Stripe operator catalog is isolated, idempotent and distinct from Payment",async()=>{
  expect(Billing.typeName).toBe("spitzli.stripe.v1.Billing");
  expect(Payment.typeName).toBe("spitzli.billing.v1.Payment");
  const client = fixture("empty");
  expect((await client.listProducts({})).products).toHaveLength(0);
  await assert.rejects(client.createProduct({...product,saleMode:SaleMode.MANAGED_PAYMENTS}),{code:Code.InvalidArgument});
  const item = await client.createProduct(product);
  expect(await client.createProduct(product)).toEqual(item);
  await assert.rejects(client.createProduct({...product,name:"Other"}),{code:Code.AlreadyExists});
  expect((await client.listProducts({})).products).toEqual([item]);
  expect((await fixture("empty").listProducts({})).products).toHaveLength(0);
  const elements = await client.checkout({...purchase,offer:item.id});
  expect(elements.uiMode).toBe("elements");
  expect(elements.url).toBeUndefined();
  expect(elements.clientSecret).toStartWith("fixture_");
});

test("Stripe configuration, feature flags, revision checks and synthetic session links",async()=>{
  const client = fixture("unconfigured");
  const status = await client.getStatus({});
  expect(status.authorized).toBeFalse();
  await assert.rejects(client.createProduct(product),{code:Code.FailedPrecondition});
  const config = await client.getConfiguration({});
  await assert.rejects(client.replaceConfiguration({...config,portalReturnUrl:"https://other.invalid"}),{code:Code.InvalidArgument});
  const revised = await client.replaceConfiguration({...config,portalReturnUrl:"https://example.invalid/account"});
  expect(revised.revision).toBe(config.revision+1);
  await assert.rejects(client.replaceConfiguration(config),{code:Code.Aborted});
  await assert.rejects(client.portal(account),{code:Code.FailedPrecondition});
  const settings = {revision:status.settings!.revision,portalEnabled:true,checkoutEnabled:false};
  await client.updateSettings(settings);
  await assert.rejects(client.updateSettings(settings),{code:Code.Aborted});
  expect((await client.portal(account)).url).toStartWith("https://example.invalid/");
  await assert.rejects(client.checkout(purchase),{code:Code.FailedPrecondition});
});

test("Hosted checkout enforces price and account matching, plan scheduling and cancellation",async()=>{
  const client = fixture();
  await assert.rejects(client.checkout({...purchase,expectedUnitAmount:999n}),{code:Code.Aborted});
  const session = await client.checkout(purchase);
  expect(session.url).toStartWith("https://example.invalid/");
  expect(await client.checkout(purchase)).toEqual(session);
  const key = {...account,sessionId:session.id};
  expect((await client.reconcile(key)).paid).toBeTrue();
  await assert.rejects(client.reconcile({...key,billingAccount:"10002"}),{code:Code.NotFound});
  const offer = await client.createProduct(product);
  const change = {...key,operationId:"change-operation-001",offer:offer.id,revision:1,
    expectedCurrency:"eur",expectedUnitAmount:offer.unitAmount};
  expect((await client.changePlan(change)).scheduled).toBeTrue();
  expect((await client.cancel({...key,operationId:"cancel-operation-001"})).cancelAtPeriodEnd).toBeTrue();
  expect((await client.reconcile(key)).cancelAtPeriodEnd).toBeTrue();
  await assert.rejects(client.changePlan({...change,operationId:"change-operation-002"}),{code:Code.FailedPrecondition});
  await assert.rejects(fixture("payment-failed").checkout(purchase),{code:Code.Unavailable});
  const late = fixture("past-due");
  const unpaid = await late.checkout(purchase);
  expect((await late.reconcile({...account,sessionId:unpaid.id})).subscriptionStatus).toBe("past_due");
});

test("Combined billing and Stripe registry keeps operator data and read-only access scoped", async () => {
  const options = {plugins:["billing","stripe"]} as const;
  const reader = createSandbox({...options,scenario:"read-only"}).context.client(Billing);
  expect((await reader.getStatus({})).environment).toBe("test");
  expect((await reader.listProducts({})).products[0]?.id).toBe("hosted");
  await assert.rejects(reader.createProduct(product),{code:Code.PermissionDenied});
  const accountView = createSandbox({...options,scope:{kind:"account"}}).context.client(Billing);
  await assert.rejects(accountView.getConfiguration({}),{code:Code.PermissionDenied});
});
