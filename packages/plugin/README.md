# @spitzli/plugin

Use the same generated service descriptor for a UI client and its local handlers.
The host supplies a Connect transport and public display metadata. This package
uses ESM and has no framework dependency.

## A local catalog

This example uses the generated Hetzner service and Connect's in-process router.
It runs without provider credentials or a network connection.

```ts
import { createRouterTransport } from '@connectrpc/connect';
import { VirtualMachines } from '@spitzli/hetzner';
import { createPluginContext, defineSandbox } from '@spitzli/plugin';

const catalog = defineSandbox({
  id: 'hetzner',
  service: VirtualMachines,
  scenarios: ['empty', 'populated'],
  create(scenario) {
    return {
      listProfiles() {
        return {
          profiles: scenario === 'empty' ? [] : [
            { name: 'small', serverType: 'cx23', location: 'fsn1' },
          ],
        };
      },
    };
  },
});

const transport = createRouterTransport(router => {
  router.service(catalog.service, catalog.create('populated'));
});

const context = createPluginContext({
  transport,
  auth: { subject: 'demo', permissions: ['profiles.read'] },
  scope: { kind: 'project', id: '9007199254740993' },
  capabilities: ['catalog'],
  settings: { region: 'fsn1' },
});

if (context.can('profiles.read') && context.supports('catalog')) {
  const { profiles } = await context.client(VirtualMachines).listProfiles({});
  console.log(profiles.map(profile => profile.name));
}
```

Define the scenarios supported by each plugin. The factory should create fresh
state for each sandbox. Unknown scenarios throw before the factory runs.
Connect returns `UNIMPLEMENTED` for missing handlers. Generated clients keep
Connect call options for cancellation, deadlines and request metadata.

## Host contract

Create a new context for each scope and signed-in identity. Scope kinds are
`operator`, `account` and `project`. Project IDs are required and all scope IDs
use positive signed 64-bit decimal strings. The context copies and freezes its
metadata, defaulting to English and the system theme. Supply only public JSON
settings selected by the host. The helper cannot determine whether an arbitrary
setting value is sensitive. Never pass a session object, provider configuration,
credentials or a privileged provider transport into UI code.

Permissions and capabilities guide what the UI displays. The host must enforce
access for every RPC. The helper never constructs a provider endpoint or forwards
auth metadata as headers. The existing `@spitzli/ui/plugin` iframe bridge keeps
its own limited context. This package grants no new access to embedded pages.

Run `bun test packages/plugin` from the workspace root.

## Routing

Supply named local destinations with `routes: { settings: "/plugins/hetzner/settings" }`
and resolve them using `context.href("settings")`. A separate admin domain can
serve the console at the root. A mounted host can inject its own prefixed path.
A missing destination returns undefined. Never infer a user's role from a URL.
The optional `services` array restricts descriptor selection in a trusted UI.
The context keeps the transport private. A privileged backend must still
authorize every RPC independently.
