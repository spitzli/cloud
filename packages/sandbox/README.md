# @spitzli/sandbox

Use this development dependency in trusted local UI code. It contains synthetic
data and Connect handlers for the actual Protobuf service descriptors. It needs
no provider accounts. It never falls back to a live provider.

## Start with the CLI

Run `spitzli sandbox start --all`, then `spitzli sandbox status --plugin stripe`.
Use `spitzli sandbox reset --plugin stripe --scenario empty` and
`spitzli sandbox stop` for the managed instance. For foreground HMR use
`spitzli ui dev` or `spitzli ui lab stripe`. See [the CLI guide](../../apps/cli/README.md#local-plugin-development).

## One-command development

From the Cloud workspace, run `bun run dev`. This opens loopback listeners
on free ports and prints the workbench and Vite preview addresses. Use
`bun run dev --port 4401 --ui-port 5173` for predictable URLs. Stop the
foreground process with Ctrl+C. Different SDK starters can run alongside the default demo on separate ports.

Try this in the Svelte lab:

1. Filter VM profiles by `arm` and stop the synthetic VM.
2. Edit the heading in `apps/console/ui/src/routes/lab/+page.svelte`.
   The filter stays selected and the VM stays stopped.
3. In the linked workbench, switch the scenario to `empty` and reset the
   group. The lab follows the change and offers to create a VM.
4. In the request editor, press Ctrl+Enter or Cmd+Enter to run a request.
   Formatting checks the JSON first. A panel code update keeps the selected
   method and draft in memory and never resubmits a write.

### Build a custom plugin screen

Run `bun run plugin:lab stripe` in a second terminal.
The first run creates two editable files under
`apps/console/ui/lab/stripe/`:

- `Preview.svelte` calls the typed local client and renders the response.
- `fixture.ts` exports a trusted `defineSandbox` factory. Change the
  sample response and save to update the running preview.

This scratch folder is Git-ignored. Move the code into your own package before shipping.
The command reuses both files on subsequent runs and refuses incomplete
directories. Select another generated SDK ID to create a separate example.
This is a minimal fixture for one unary method. A service without a suitable
read gets a placeholder response. The standard workbench remains the place
to exercise all built-in handlers. For an existing factory run
`bun run plugin:watch --plugins hetzner --fixture ./profiles.ts`. Use a
default export with the same ID and service as the selected SDK. Only load
trusted code. A fixture runs in the local development process.

### What changes on save

| Change | Result |
| --- | --- |
| Svelte UI or component CSS | Vite HMR. The server state survives. A full browser reload can still reset component state. |
| Workbench template, examples or panel code | Hot replacement of the panel. Server state and the request draft survive. |
| Local handler or fixture module | Replace affected groups at their existing addresses, preserving the selected scenario and starting with fresh data. Common modules can affect every group. |
| Protobuf or generator inputs | Stage, lint and verify existing SDK outputs, then refresh plugin clients and groups. New package layouts, changed pins and conflicting local edits require manual review. |
| Trusted Hetzner Rust checkout with `--native-source DIR` | Rebuild offline, wait for the replacement RPC handshake and then switch the local bridge. The new provider starts with fresh state. |

Changes to CLI wiring or dependency manifests require a restart. Workbench
edits apply to the page source and compiled locale file. For gettext changes
run `python3 tools/plugin-dev/compile-locale.py`. A failed build leaves the
previous runtime in place. Check the terminal, correct the source and save.
Use `bun run plugins:test:watch` to exercise real edits in a temporary copy.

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

From the Cloud checkout with Bun 1.4.3 installed:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run plugin:dev --list
bun run plugin:dev --plugins hetzner,cloudflare,billing,stripe --port 4400 --origin http://localhost:5173
```

Open the printed `origin` for the scenario switcher, VM example, supported
methods and recent calls. The panel reset discards every draft in this process.
The second address, `grpc`, is HTTP/2 for Node and Rust. Both use IPv4
loopback. Use only a trusted workstation. Local processes can access these
synthetic listeners. Cookies set by other services on 127.0.0.1 can reach any
loopback port. The HTTP workbench discards them before dispatch. Authorization
headers are rejected. The native gRPC listener rejects both. For HMR run the UI's usual dev command at the allowed origin.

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


## Test the organization

```sh
bun run plugin:all --port 4400
```

Open [the workbench](http://127.0.0.1:4400/) or a direct link such as
[Stripe products](http://127.0.0.1:4400/?plugin=stripe&method=Billing.ListProducts).
Search by repository or plugin ID, pick an operation, edit its example JSON
and run the request. The **Client example** section provides Connect-Web and
Node snippets for RPCs. The **Release plan** section reports local preparation
for the matching repository revision. It has no publication controls.

Each entry in `--all` gets its own state, history, reset and Connect prefix
`/p/<id>`. Each SDK has its own gRPC listener. This allows different providers
of the same Protobuf service to run simultaneously. For one linked scenario
use `--plugins billing,stripe`. All plugins in a named group share the reset,
event log, unprefixed RPC endpoint and gRPC port. Tabs connected to the same
sandbox share its state. Keep the workstation trusted. The dev-origin option
exposes RPCs only. Run legacy JSON actions from the local panel's own origin.

The main group lists implementation repositories. Secondary providers include
R2 and Hetzner DNS. The last group lists additional contract families. A local
action or fixture exercises synthetic behavior. It does not execute an untrusted
repository's own UI or contact an external service. Some mutations require
preconditions. Stop the VM before resizing, create a snapshot before restoring,
and check out a Stripe session before reconciling it.

The tracked catalog contains public repositories only. Authorized developers
can use `bun run plugins:audit` to refresh private metadata locally, and
`bun run plugins:release-plans` to check local release files. Review any public
inventory drift before using `bun run plugins:audit --update-public`. Restart
the process after a refresh. The CLI never loads executable code from that cache.
See sdk/ORG-RELEASE.md for private data boundaries and opt-in release setup.
