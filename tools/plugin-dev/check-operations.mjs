// Run each advertised operation from a clean fixture. Test non-advertised SDK
// methods separately so an unimplemented RPC never counts as a working mock.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fromJsonString } from "@bufbuild/protobuf";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";
import catalog from "../../packages/providers/catalog.json" with { type: "json" };
import { example } from "./examples.ts";

const sdkResolver = createRequire(new URL("../../packages/sandbox/package.json", import.meta.url));

async function setup(id, name, run) {
  switch (name) {
    case "Billing.ChangePlan":
    case "Billing.Cancel":
    case "Billing.Reconcile":
      if (id === "stripe") await run("Billing.Checkout");
      break;
    case "Databases.GetOperation":
      await run("Databases.Ensure");
      break;
    case "VirtualMachines.Resize":
      await run("VirtualMachines.Power", { action: "POWER_ACTION_SHUTDOWN" });
      break;
    case "VirtualMachines.RestoreSnapshot":
    case "VirtualMachines.DeleteSnapshot":
      await run("VirtualMachines.CreateSnapshot");
      break;
    case "domains.delete":
      return { resource_id: (await run("domains.create")).resource_id };
    case "credentials.create":
      return { revision: (await run("credentials.revoke")).revision };
    case "buckets.delete":
      return { revision: (await run("buckets.purge")).revision };
  }
  return {};
}

async function call(client, rpc, input) {
  const request =
    rpc.input.typeName === "spitzli.billing.v1.Request"
      ? { inputJson: new TextEncoder().encode(JSON.stringify(input)) }
      : fromJsonString(rpc.input, JSON.stringify(input));
  const result = client[rpc.localName](request, { timeoutMs: 8000 });
  if (rpc.methodKind === "unary") {
    const message = await result;
    assert.equal(message.$typeName, rpc.output.typeName);
    return message;
  }
  let count = 0;
  for await (const message of result) {
    assert.equal(message.$typeName, rpc.output.typeName);
    count++;
  }
  assert.ok(count > 0);
}

export async function checkOperations(page, origin, entries) {
  let supported = 0,
    unimplemented = 0,
    actions = 0;
  assert.ok(Object.keys(catalog).every((id) => entries.some((entry) => entry.id === id)));
  for (const { id } of entries) {
    const base = origin + "/p/" + id;
    const reset = async (scenario = "populated") => {
      const response = await fetch(base + "/__sandbox?scenario=" + scenario, {
        method: "POST",
        headers: { "x-sandbox-action": "reset" },
      });
      assert.equal(response.status, 200, id + " reset");
      const state = await response.json();
      assert.equal(state.scenario, scenario);
      return state;
    };
    const info = await reset();
    const methods = new Set(info.methods);
    const expected = info.actions.map((action) => action.name);
    actions += expected.length;
    if (Object.hasOwn(catalog, id)) {
      const sdk = await import(sdkResolver.resolve("@spitzli/" + id));
      const { createClients } = await import(sdkResolver.resolve("@spitzli/" + id + "/node"));
      const clients = createClients({ baseUrl: info.grpc });
      const transport = createConnectTransport({ baseUrl: base });
      for (const serviceName of catalog[id]) {
        const service = sdk[serviceName];
        const node = clients[serviceName[0].toLowerCase() + serviceName.slice(1)];
        const web = createClient(service, transport);
        const run = (name, patch = {}) => {
          const rpc = service.methods.find((m) => serviceName + "." + m.name === name);
          assert.ok(rpc, id + " " + name);
          return call(node, rpc, { ...example(rpc, "42"), ...patch });
        };
        for (const rpc of service.methods) {
          const name = serviceName + "." + rpc.name;
          await reset();
          if (!methods.delete(service.typeName + "/" + rpc.name)) {
            for (const client of [node, web]) {
              await assert.rejects(call(client, rpc, {}), { code: Code.Unimplemented }, id + " " + name);
            }
            unimplemented++;
            continue;
          }
          expected.push(name);
          try {
            await run(name, await setup(id, name, run));
            await reset("permission-denied");
            await assert.rejects(run(name), { code: Code.PermissionDenied });
          } catch (error) {
            throw Error(id + " " + name, { cause: error });
          }
          supported++;
        }
      }
    }
    assert.equal(methods.size, 0, id + " has methods absent from the SDK");
    await reset();
    await page.goto(origin + "/?plugin=" + id);
    await page.locator("#method option").first().waitFor({ state: "attached" });
    const options = await page
      .locator("#method option")
      .evaluateAll((items) => items.map((item) => item.value));
    assert.deepEqual(options.sort(), expected.sort(), id + " menu");
    const run = async (name, patch = {}) => {
      await page.selectOption("#method", name);
      if (Object.keys(patch).length) {
        const value = JSON.parse(await page.inputValue("#input"));
        await page.fill("#input", JSON.stringify({ ...value, ...patch }));
      }
      await page.click("#run");
      await page.waitForFunction(() => /^(OK|Error)/.test(document.querySelector("#timing").textContent));
      const result = await page.locator("#result").innerText();
      assert.equal(
        await page.locator("#result").getAttribute("data-error"),
        null,
        id + " " + name + " " + result.slice(0, 120),
      );
      return JSON.parse(result);
    };
    for (const name of options) {
      await reset();
      await run(name, await setup(id, name, run));
    }
  }
  console.log(
    supported,
    "RPCs via browser and Node gRPC including denial checks,",
    actions,
    "browser actions,",
    unimplemented,
    "explicitly unimplemented via both transports",
  );
}
