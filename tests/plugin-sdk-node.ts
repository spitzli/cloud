// Run directly with Node 24, or via the isolated offline npm package check.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http2";
import { Code, ConnectError } from "@connectrpc/connect";
import { connectNodeAdapter, Http2SessionManager } from "@connectrpc/connect-node";
import { VirtualMachines } from "@spitzli/hetzner";
import { createClients } from "@spitzli/hetzner/node";

import { Billing as StripeBilling, Payment } from "@spitzli/stripe";
import { createClients as stripeClients } from "@spitzli/stripe/node";

const server = createServer(connectNodeAdapter({
  grpc: true, grpcWeb: false, connect: false,
  routes(router) {
    router.service(StripeBilling, { getStatus: () => ({environment:"test",customerCount:2n}) });
    router.service(Payment, { checkout: request => ({resultJson: request.inputJson}) });
    router.service(VirtualMachines, {
      listProfiles(_input, context) {
        if (context.requestHeader.get("x-request-id") !== "local-catalog") {
          throw new ConnectError("Missing request ID", Code.InvalidArgument);
        }
        return {defaultProfile: "small", profiles: [{name:"small", serverType:"cx23"}]};
      },
    });
  },
}));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert(address && typeof address === "object");
const baseUrl = "http://127.0.0.1:" + address.port;
const sessionManager = new Http2SessionManager(baseUrl);
try {
  const { billing, payment } = stripeClients({baseUrl, sessionManager, defaultTimeoutMs: 3000});
  assert.equal(StripeBilling.typeName, "spitzli.stripe.v1.Billing");
  assert.equal(Payment.typeName, "spitzli.billing.v1.Payment");
  assert.equal((await billing.getStatus({})).customerCount, 2n);
  const inputJson = new TextEncoder().encode("{}");
  assert.deepEqual(Array.from((await payment.checkout({inputJson})).resultJson), Array.from(inputJson));
  const { virtualMachines } = createClients({baseUrl, sessionManager, defaultTimeoutMs: 3000});
  await assert.rejects(virtualMachines.listProfiles({}),
    (error: unknown) => error instanceof ConnectError && error.code === Code.InvalidArgument);
  const catalog = await virtualMachines.listProfiles({}, {headers: {"x-request-id": "local-catalog"}});
  assert.equal(catalog.defaultProfile, "small");
  assert.equal(catalog.profiles[0]?.serverType, "cx23");
} finally {
  sessionManager.abort();
  server.close();
}
