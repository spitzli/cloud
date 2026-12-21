# @spitzli/sandbox

Use this development dependency in trusted local UI code. It contains synthetic
data and Connect handlers for the actual Protobuf service descriptors. It needs
no provider accounts. It never falls back to a live provider.

## In-process development

```ts
import { createSandbox } from "@spitzli/sandbox";
import { VirtualMachines } from "@spitzli/hetzner";

const sandbox = createSandbox({
  plugins: ["hetzner", "cloudflare", "billing", "stripe"],
  scenario: "populated",
  routes: { settings: "/plugins/hetzner/settings" },
});
const vm = sandbox.context.client(VirtualMachines);
const { profiles } = await vm.listProfiles({});
console.log(profiles.map(p => p.name));
```

A new instance starts with independent data. Select one implementation per
fully qualified service on a transport. Use separate instances to exercise
e.g. Cloudflare and Hetzner DNS in parallel. Each catalog lists available
providers, not installations or permission grants. The installation fixture
is the string `9007199254740993`. Never enter real secrets.

Each plugin uses the same service for mocks, clients and native gRPC.
`defineSandbox` from `@spitzli/plugin` lets a plugin author provide
additional partial handlers via `createSandbox({ definitions: [definition],
scenario: "demo" })`. Unknown scenarios fail at startup. An omitted method
returns Connect Unimplemented. The separate `methods` list shows exactly
which RPCs are simulated. The mock registry is a dev dependency and includes
all provider families. A production frontend should import only its own SDK
and receive the approved context from its host.

## Scenarios

- `populated` and `empty` create fresh fixtures. Empty retains static catalogs.
- `permission-denied`, `read-only`, `offline`, `rate-limited` and `slow`
  exercise errors or a three-second delay without upstream activity.
- Hetzner also supports `provisioning` and `unavailable`. Try VM profiles
  `small`, `medium` and `arm`.
- Billing and Stripe support `past-due`, `payment-failed` and `unconfigured`.
  Unrelated providers use populated fixtures. Billing uses simplified periods
  and price calculations. Payment links use example.invalid.
- Authorization and scope are UI fixtures. The sandbox is not an IAM validator.
  Use separate instances for separate test tenants. Permission hints are
  display data. Real calls require host-side checks.

## Local development server

From the Cloud checkout with Node 24 and Bun 1.4.3 installed:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run plugin:dev --list
bun run plugin:dev --plugins hetzner,cloudflare,billing,stripe --port 4400 --origin http://localhost:5173
```

Open the printed `origin` for the scenario switcher, VM example, supported
methods and recent calls. The panel reset discards every draft in this process.
The second address, `grpc`, is HTTP/2 for Node and Rust. Both use IPv4
loopback. Use only a trusted workstation. Local processes can access these
synthetic listeners. Browser clients must omit cookies and authorization
headers. For HMR run the UI's usual dev command at the allowed origin.

```ts
import { createConnectTransport } from "@connectrpc/connect-web";
import { createPluginContext } from "@spitzli/plugin";
import { VirtualMachines } from "@spitzli/hetzner";

const context = createPluginContext({
  services: [VirtualMachines],
  transport: createConnectTransport({ baseUrl: "http://127.0.0.1:4400" }),
  scope: { kind: "operator" },
  auth: { subject: "10001", permissions: ["read"] },
});
const catalog = await context.client(VirtualMachines).listProfiles({});
```

Use `bun run plugin:dev --native` for the optional Rust Hetzner service.
It requires the pinned adjacent repository, toolchain and cached dependencies.
See `tools/hetzner-sandbox/README.md`. This mode supports `empty`, `populated`
and `lost-create`. Its fake upstream is never the real Hetzner API.

Use `--scope operator` (the default), `--scope project:42` or
`--scope account:9007199254740994`. Account mode supports the matching
personal directory lookup only. Project mode rejects privileged billing,
directory and plugin-control operations and checks explicit project bindings.
Unscoped resources are isolated by sandbox instance. Open `/?lang=de` for
German panel labels. Run `python3 tools/plugin-dev/compile-locale.py` after
editing its gettext source. The default language is English.
