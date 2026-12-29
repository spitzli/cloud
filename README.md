<p align="center">
  <img src="docs/images/repository/readme-banner.png" alt="Spitzli Cloud — One control plane. Your cloud." width="100%" />
</p>

<p align="center">
  <a href="https://spitzli.cloud">Website</a> ·
  <a href="https://docs.spitzli.cloud">Documentation</a> ·
  <a href="https://github.com/cloud-plugin">Plugins</a> ·
  <a href="https://github.com/spitzli/cloud/issues">Issues</a> ·
  <a href="docs/development.md">Developer guide</a>
</p>

<p align="center">
  <img alt="Status: active development" src="https://img.shields.io/badge/status-active%20development-2dd4bf?style=flat-square&labelColor=1a1a20" />
  <img alt="Core: AGPL-3.0" src="https://img.shields.io/badge/core-AGPL--3.0-2dd4bf?style=flat-square&labelColor=1a1a20" />
  <img alt="SDKs and contracts: Apache-2.0" src="https://img.shields.io/badge/SDKs%20%26%20contracts-Apache--2.0-2dd4bf?style=flat-square&labelColor=1a1a20" />
  <img alt="Rust" src="https://img.shields.io/badge/rust-1.98-2dd4bf?style=flat-square&logo=rust&labelColor=1a1a20" />
  <a href="https://github.com/cloud-plugin"><img alt="Plugins" src="https://img.shields.io/badge/plugins-cloud--plugin-2dd4bf?style=flat-square&labelColor=1a1a20" /></a>
</p>

# Spitzli Cloud

**One control plane. Your cloud.** The open-source, self-hosted cloud you build out of plugins.

Spitzli Cloud is a control plane written in Rust. It gives you what you
know from Vercel or Railway: workspaces, projects, deployments, domains,
team access and an API for all of it. It runs on infrastructure you
control. Hosting, identity, DNS, VMs, storage and queues are all
**plugins**. Swap Kubernetes for Docker or Hetzner for another cloud
without touching the Core.

> [!WARNING]
> **Spitzli Cloud is in active development.** APIs, contracts and
> database migrations still change. Don't run production workloads on
> it yet. Feedback, issues and plugin ideas are very welcome.

## Why Spitzli Cloud?

| You want… | Today you use… | Spitzli Cloud |
| --- | --- | --- |
| Build from Git → running app with custom domains | Vercel, Railway, Render | ✅ Self-hosted PaaS on your own servers. Kubernetes, Docker and BuildKit are plugins |
| Sell hosted apps to customers, with provisioning | WHMCS plus custom scripts | 🚧 **Offerings and instances**: define a SaaS once, and Core provisions a dedicated instance per customer |
| Full building blocks: VMs, DNS, buckets, queues | Google Cloud, AWS | 🚧 Provider contracts for `vm`, `dns`, `bucket`, `queue` and `cluster`, filled by plugins |
| Keep data where you want it | Mostly the US | ✅ Runs wherever you deploy it. The reference setup is EU-only |

✅ = usable in the current branch · 🚧 = in active development

## Plugins first

The Core stays small: identity, organizations, IAM, audit, an API in
several protocols, and orchestration. Everything that touches a real
system is a plugin. A plugin is either a Rust library compiled into Core
or a standalone gRPC process. Both use the same versioned Protobuf
contracts.

```mermaid
flowchart LR
    subgraph Clients
        CLI[spitzli CLI]
        Console[Console & Operator panel]
        SDK[Rust / TypeScript SDK]
        MCP[AI agents via MCP]
    end
    subgraph Core["Spitzli Cloud Core (Rust)"]
        API[Connect · gRPC · REST · WebSocket · MCP]
        IAM[Organizations · IAM with Cedar · Audit]
        ORC[Orchestration · Offerings & Instances · Workers]
    end
    subgraph Plugins["Plugins (gRPC contracts)"]
        H[hosting<br/>Kubernetes · Docker]
        I[identity<br/>Zitadel]
        B[builds<br/>BuildKit]
        Q[queue<br/>RabbitMQ]
        D[domains & DNS<br/>App Domains]
        V[vm · dns · bucket<br/>infrastructure plugins]
        X[your plugin]
    end
    Clients --> API --> IAM --> ORC
    ORC --> H & I & B & Q & D & V & X
```

### Available plugins

All official plugins live in the **[cloud-plugin](https://github.com/cloud-plugin)**
organization. Core pins them by commit in [`plugins.lock.json`](plugins.lock.json).

| Plugin | Contract | What it does |
| --- | --- | --- |
| [kubernetes](https://github.com/cloud-plugin/kubernetes) | hosting | Run apps on any Kubernetes cluster |
| [docker](https://github.com/cloud-plugin/docker) | hosting | Run apps on a single Docker host |
| [buildkit](https://github.com/cloud-plugin/buildkit) | builds | Build images from Git with BuildKit |
| [app-domains](https://github.com/cloud-plugin/app-domains) | domains | Domain reservations, DNS verification and routing |
| [zitadel](https://github.com/cloud-plugin/zitadel) | identity | Organizations, login and SSO through Zitadel |
| [rabbitmq](https://github.com/cloud-plugin/rabbitmq) | queue | Durable event delivery through RabbitMQ |
| [hetzner](https://github.com/cloud-plugin/hetzner) | vm · dns | Hetzner Cloud servers and Hetzner DNS |
| [cloudflare](https://github.com/cloud-plugin/cloudflare) | dns · bucket | Cloudflare DNS, proxy, tunnels and EU R2 buckets |
| [billing](https://github.com/cloud-plugin/billing) | billing | Subscription, usage and invoice records |
| [stripe](https://github.com/cloud-plugin/stripe) | payment | Stripe test accounts and Checkout |
| [dedicated-vm](https://github.com/cloud-plugin/dedicated-vm) | runner | Provisions one VM per offering instance with k3s and Helm |
| [project-status](https://github.com/cloud-plugin/project-status) | extension | Sample provider and end-to-end test plugin |
| [release-checklist](https://github.com/cloud-plugin/release-checklist) | UI | Example UI-only plugin in a sandbox |

### Use a plugin from the CLI

Use `spitzli addon list` and `spitzli addon describe ID` to discover
installed actions and grants. The [CLI guide](apps/cli/README.md) covers
operator access, lifecycle changes, the private Stripe test listener and
project-scoped reads. A generated SDK alone does not grant CLI access.

### Write your own

For a standalone SvelteKit page, run `spitzli plugin create my-tool`.
The [Backup Planner](examples/backup-planner/README.md) shows how to use
`@spitzli/ui` and test the built page against the Console security policy.

For a Rust project read, [install the same CLI](https://docs.spitzli.cloud/developers/cli#install-the-cli)
and choose a namespace.

```sh
spitzli plugin create invoice-status --namespace acme.invoices.v1
cd invoice-status
spitzli plugin test
```

The CLI bundles the [Rust template](https://github.com/cloud-plugin/template).
Run `spitzli plugin dev` to try the read or `spitzli plugin descriptor` after
editing the schema. See the [provider integration test](docs/development.md#scaffold-and-validate-an-independent-provider)
for grant checks against a disposable Core.

Plugins can declare feature switches, so operators turn single
capabilities on or off (for example VM snapshots or DNS proxying), and
ownership markers, so a plugin never touches resources it didn't create.

## Offerings and instances

Spitzli Cloud's SaaS mode is optional. An operator writes an **offering**
in YAML: a Helm chart, the fields the customer fills in, generated
secrets and the target infrastructure. Core turns every new customer into
a dedicated **instance**:

- Typed fields with edit and reveal rules per role. Secrets are
  encrypted with AES-256-GCM and bound to their instance and field.
- Generated values such as a break-glass password, shown once, delivered
  only as a bcrypt hash.
- A runner protocol (`PUT/DELETE /v2/instances/<id>`) with generations,
  idempotency keys and one-time value tokens. Secrets never land in jobs,
  logs or runner state.
- Ordered teardown: DNS → server → storage. Deletion only completes once
  every part is confirmed gone, after a grace period the customer can
  cancel.
- Operator access to a secret requires a reason and a fresh MFA login,
  and the customer sees it in their audit log.

See [`examples/saas`](examples/saas/README.md) for the protocol.

## Quick start

You need Docker on Linux, Rust 1.100.0, Bun 1.4.3, Node.js 24, the PostgreSQL 19
client tools, OpenSSL and [just](https://github.com/casey/just).

```sh
git clone https://github.com/spitzli/cloud && cd cloud
just plugin-sources              # fetch the pinned plugins
bun install --frozen-lockfile
just demo-ui                     # disposable Core + browser console
```

`just demo` starts the API only and prints a TLS address with synthetic
credentials. `just check` runs the full lint and test suite. The
[developer guide](docs/development.md) covers profiles, distributions,
SDK releases and every test recipe.

## What's in this repository

| Path | Contents |
| --- | --- |
| `apps/server` | The Core server: API, workers, SaaS and instance runners |
| [`apps/console`](apps/console/README.md), [`apps/operator`](apps/operator/README.md) | Customer console and operator panel |
| [`apps/cli`](apps/cli/README.md) | The `spitzli` CLI |
| `crates/` | Domain, IAM (Cedar), storage ports, Provider SDK, wire types, Rust SDK, [Maylily IDs](crates/maylily/README.md) |
| `contracts/` | Public Protobuf contracts, also on [Buf](https://buf.build/spitzli/cloud) |
| `providers/` | Built-in adapters: PostgreSQL, OpenDAL storage, Dragonfly, memory cache and queue |
| `examples/` | Remote provider, SaaS runner protocol, UI-only plugin |

## Contributing

Issues, discussions and pull requests are welcome. Read
[CONTRIBUTING.md](CONTRIBUTING.md) first. New plugins belong in their own
repository; they can be added to the
[cloud-plugin](https://github.com/cloud-plugin) organization. Please
report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

The Core server and consoles are licensed under
[AGPL-3.0-only](LICENSE). Contracts, SDKs, the CLI, provider adapters and
plugin tooling use [Apache-2.0](LICENSES/Apache-2.0.txt), so plugins and
clients can use any license. The [license map](LICENSING.md) has the
details.

## Plugin SDKs and local UI development

Use the [Rust CLI](apps/cli/README.md#local-plugin-development) with Bun to create a
standalone SvelteKit project. The installed CLI includes the development kit.

```sh
spitzli plugin create my-plugin
cd my-plugin
spitzli plugin dev
```


Start the Svelte lab and the API workbench with `bun run dev` after installing the
workspace dependencies. The [sandbox guide](packages/sandbox/README.md)
covers the local panel, Connect transport and optional native Rust provider.
See [plugin clients](sdk/README.md) for Node, Rust, code generation and releases.

Run `bun run plugins:test` to exercise the advertised RPCs and local actions in
Chromium, test Node gRPC clients and check that unsupported methods return
`UNIMPLEMENTED`. Run `bun run cli:check --all-labs` to open every SDK starter
from a standalone CLI installation. Both checks use disposable fixtures.
They require Playwright Chromium and make no live provider calls.
