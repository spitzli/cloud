import { create, equals, toJsonString, type DescMessage, type MessageShape } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import {
  type Billing, BuyerKind, CheckoutUi, SaleMode, ConfigurationSchema, ProductSchema,
  CheckoutRequestSchema, CreateProductRequestSchema, PortalRequestSchema, PaymentStatusSchema,
  CancellationRequestSchema, ChangePlanRequestSchema, type Product, type PaymentStatus,
} from "@spitzli/stripe";

function fail(message: string, code = Code.InvalidArgument): never {
  throw new ConnectError(message, code);
}
const account = "acct_sandbox";
const base = "https://example.invalid/";

// The Stripe operator service is independent of the billing Payment RPCs.
// One synthetic customer, no provider credentials and no external destinations.
export function stripe(scenario: string): Partial<ServiceImpl<typeof Billing>> {
  let configured = scenario !== "unconfigured";
  let config = create(ConfigurationSchema, {
    account, credentials: "sandbox", revision: 1, customers: {"10001": "cus_sandbox"},
    portalReturnUrl: base + "return",
    catalog: {successUrl: base + "success", cancelUrl: base + "cancel", invoiceCountries: ["DE"],
      buyerKinds: ["consumer", "business"]},
  });
  let flags = {checkoutEnabled: configured, portalEnabled: configured, revision: 1};
  const products = new Map<string, Product>();
  const sessions = new Map<string, PaymentStatus>();
  const attempts = new Map<string, {signature: string; receipt: unknown}>();
  if (configured && scenario !== "empty") {
    products.set("hosted", create(ProductSchema, {id:"hosted", name:"Hosted", currency:"eur",
      unitAmount:1200n, taxCode:"txcd_10000000", saleMode:SaleMode.DIRECT, checkoutUi:CheckoutUi.HOSTED,
      stripePrice:"price_sandbox", revision:1}));
  }
  function ready() {
    if (!configured) fail("Configure the sandbox account first.", Code.FailedPrecondition);
  }
  function customer(id:string) {
    ready();
    if (id !== "10001") fail("Unknown sandbox billing account.", Code.NotFound);
    return "cus_sandbox";
  }
  function price(input:{offer:string; revision:number; expectedCurrency?:string; expectedUnitAmount?:bigint}) {
    const offer = products.get(input.offer) ?? fail("Unknown offer.",Code.NotFound);
    if (input.revision !== offer.revision ||
        (input.expectedCurrency !== undefined && input.expectedCurrency !== offer.currency) ||
        (input.expectedUnitAmount !== undefined && input.expectedUnitAmount !== offer.unitAmount))
      fail("Offer changed.", Code.Aborted);
    return offer;
  }
  function find(input:{billingAccount:string; attemptKey:string; sessionId:string}) {
    customer(input.billingAccount);
    const status = sessions.get(input.sessionId);
    if (!status || status.attemptKey !== input.attemptKey || status.billingAccount !== input.billingAccount)
      fail("Unknown checkout.",Code.NotFound);
    return status;
  }
  function once<D extends DescMessage, R>(schema:D, input:MessageShape<D>, key:string, apply:()=>R):R {
    if (!/^[a-zA-Z0-9_-]{16,128}$/.test(key)) fail("Expected a 16 to 128 character attempt or operation key.");
    const id = schema.typeName + "/" + key;
    const signature = toJsonString(schema,input);
    const prior = attempts.get(id);
    if (prior) {
      if (prior.signature !== signature) fail("Retry changed the request.",Code.AlreadyExists);
      return prior.receipt as R;
    }
    const receipt = apply();
    attempts.set(id,{signature,receipt});
    return receipt;
  }
  return {
    getStatus: () => ({
      environment:"test", settings:flags, authorized:configured, catalogEnabled:configured,
      account:configured ? account : "", customerCount:configured ? 1n : 0n,
      offers:[...products.values()].map(({id,revision,currency,unitAmount})=>({id,revision,currency,unitAmount})),
    }),
    getConfiguration: () => config,
    replaceConfiguration(next) {
      if (next.revision !== config.revision) fail("Configuration changed.",Code.Aborted);
      // The fixture only accepts its own bindings and a local return path.
      const candidate = create(ConfigurationSchema,{...config, portalReturnUrl:next.portalReturnUrl});
      if (!/^https:\/\/example\.invalid\/[a-zA-Z0-9/_-]*$/.test(next.portalReturnUrl) ||
          !equals(ConfigurationSchema,candidate,next)) fail("Keep the demo bindings and use an example.invalid return URL.");
      config = create(ConfigurationSchema,{...candidate,revision:config.revision+1});
      configured = true;
      return config;
    },
    updateSettings(input) {
      ready();
      const {checkoutEnabled,portalEnabled,revision} = input;
      if (revision !== flags.revision) fail("Settings changed.",Code.Aborted);
      if (checkoutEnabled === undefined || portalEnabled === undefined) fail("Set both feature flags.");
      flags = {checkoutEnabled,portalEnabled,revision:revision+1};
      return {};
    },
    listProducts:()=>({products:[...products.values()]}),
    createProduct(input) {
      ready();
      return once(CreateProductRequestSchema,input,input.attemptKey,()=>{
        const {name,unitAmount,taxCode,saleMode,checkoutUi} = input;
        if (!name || name !== name.trim() || [...name].length > 100 || /\p{Cc}/u.test(name) ||
            unitAmount < 50n || unitAmount > 99999999n || !/^txcd_[0-9]{8}$/.test(taxCode) ||
            ![SaleMode.DIRECT,SaleMode.MANAGED_PAYMENTS].includes(saleMode) ||
            ![CheckoutUi.HOSTED,CheckoutUi.ELEMENTS].includes(checkoutUi) ||
            (saleMode === SaleMode.MANAGED_PAYMENTS && checkoutUi === CheckoutUi.ELEMENTS))
          fail("Invalid product or checkout mode.");
        const id = "sandbox-" + (products.size+1);
        const product = create(ProductSchema,{id,name,unitAmount,taxCode,saleMode,checkoutUi,
          currency:"eur",revision:1,stripePrice:"price_"+id});
        products.set(id,product);
        return product;
      });
    },
    checkout(input) {
      const customerId = customer(input.billingAccount);
      if (!flags.checkoutEnabled) fail("Checkout disabled.",Code.FailedPrecondition);
      if (input.invoiceCountry !== "DE" || ![BuyerKind.BUSINESS,BuyerKind.CONSUMER].includes(input.buyerKind))
        fail("Use the demo country DE and select a buyer kind.");
      return once(CheckoutRequestSchema,input,input.attemptKey,()=>{
        const offer = price(input);
        if (scenario === "payment-failed") fail("Sandbox payment failed.", Code.Unavailable);
        const sessionId = "cs_sandbox_" + (sessions.size+1);
        const paid = scenario !== "past-due";
        sessions.set(sessionId,create(PaymentStatusSchema,{
          billingAccount:input.billingAccount, attemptKey:input.attemptKey, sessionId,
          account, customer:customerId, offer:offer.id, revision:offer.revision,
          currency:offer.currency, unitAmount:offer.unitAmount, invoiceCountry:input.invoiceCountry,
          subscriptionId:"sub_"+sessionId, subscriptionStatus:paid?"active":"past_due",
          status:"complete",paymentStatus:paid?"paid":"unpaid",paid,active:paid,
        }));
        return offer.checkoutUi === CheckoutUi.ELEMENTS
          ? {id:sessionId,uiMode:"elements",clientSecret:"fixture_"+sessionId}
          : {id:sessionId,uiMode:"hosted",url:base+sessionId};
      });
    },
    portal(input) {
      customer(input.billingAccount);
      if (!flags.portalEnabled) fail("Portal disabled.",Code.FailedPrecondition);
      return once(PortalRequestSchema,input,input.attemptKey,()=>{
        const id = "portal_sandbox_"+(attempts.size+1);
        return {id,url:base+id};
      });
    },
    reconcile: input => find(input),
    cancel(input) {
      const status = find(input);
      return once(CancellationRequestSchema,input,input.operationId,()=>{
        status.cancelAtPeriodEnd = true;
        const {billingAccount,sessionId,subscriptionId,cancelAtPeriodEnd} = status;
        return {billingAccount,sessionId,subscriptionId,cancelAtPeriodEnd};
      });
    },
    changePlan(input) {
      const {billingAccount,sessionId,subscriptionId,cancelAtPeriodEnd} = find(input);
      return once(ChangePlanRequestSchema,input,input.operationId,()=>{
        if (cancelAtPeriodEnd) fail("Cancellation already scheduled.",Code.FailedPrecondition);
        const offer = price(input);
        return {billingAccount,sessionId,subscriptionId,offer:offer.id,revision:offer.revision,scheduled:true};
      });
    },
  };
}
