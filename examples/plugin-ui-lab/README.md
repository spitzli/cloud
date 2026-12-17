# Plugin UI lab

Eight browser prototypes for the same project-scoped backup panel. Each uses
the same two fixture projects, fake backups and two selectable releases.

| Variant | Host and plugin |
| --- | --- |
| Mount | SvelteKit loads a versioned ES module and calls its `mount` export. |
| Piral | Piral's React shell discovers a pilet from the local catalog. The pilet uses Piral's `registerPage` API to render its React page. |
| Piral + Mount | SvelteKit keeps routing. `piral-base` runs the pilet's `setup`, which registers a Svelte panel through the same `mount` contract as the first variant. |
| Declarative | SvelteKit receives a versioned JSON declaration and renders it with its own backup components. |
| Module Federation | SvelteKit loads a real Vite Federation remote for the selected release and shares its Svelte runtime. Both releases use the same `mount` contract as the direct ES module. |
| single-spa | SvelteKit gives the direct ES module to a single-spa root parcel, which runs the panel's mount and unmount lifecycle. |
| Luigi Web Component | Luigi Container imports a versioned custom element. The element renders the Svelte panel and calls the host's fixture API through its context. |
| ILC | Namecheap ILC composes the initial HTML from a shell and backup fragments. ILC's SPA runtime mounts the interactive Svelte panel and handles route changes. |

Both Piral variants use Piral's loader hook with a small native ESM adapter
for the lab's local artifacts. The versions are fixture releases. All variants
use the same host API for listing and recording fake backups.

## Run locally

From the repository root with Bun, Node.js 22.17 or newer and local Docker:

```bash
cd examples/plugin-ui-lab
bun install --frozen-lockfile
bun run start
```

Open [the lab](http://127.0.0.1:41737/) and select a variant in the sidebar.
Create a backup in **Studio**, then switch to **Shop** or **Archiv**. Archiv
has no installation. Switch between versions **1.0.0** and **2.0.0** to see
the release change while the fixture data stays in place. The lab binds
only to loopback. Restarting it resets its in-memory data. The lab starts the
pinned ILC 3.0.0 image with a loopback-only published port and supplies the
read-only fixture catalog, template and fragments through a dedicated Unix
socket. Stopping the lab removes its ILC container.

The lab models installation and project eligibility. It uses no production
credentials, backups, tenant data or provider connections.

## Verify

With the lab running, use a second terminal in this directory:

```bash
bun run check
bunx --no-install playwright install --only-shell chromium
bun run test
```

The browser test checks all eight variants with the same scenarios and
verifies that the pages render without iframe elements. Set `PLUGIN_UI_LAB_PORT` when starting
on a different port and `PLUGIN_UI_LAB_ORIGIN` for the matching test URL.

## Benchmark

```bash
bun run bench
```

The benchmark starts an isolated copy of the lab on loopback port 41738. It
measures 24 samples per variant and profile, rotates the order across rounds,
and writes the observations to `bench-results/results.json`. The two profiles
are local and Chromium-throttled (4× CPU slowdown, 75 ms latency, 10 Mbit/s down,
4 Mbit/s up). Backup creation and the 30-cycle cleanup check run locally against
a fresh fixture for each variant. Set `PLUGIN_UI_LAB_BENCH_PORT` to change the
port and `PLUGIN_UI_LAB_SAMPLES` for a shorter or longer run. The report distinguishes first panel markup
from the time when the backup action becomes usable. The workload mounts one
backup plugin at a time, so it measures the overhead of this Federation path
rather than the savings from sharing libraries among many plugins.

## Luigi lifecycle fix

The normal build uses the published Luigi Container 1.8.0. To test a local
upstream fix, first build the Luigi Container from its source checkout, then
pass the absolute path to the generated bundle:

```bash
PLUGIN_UI_LAB_LUIGI_BUNDLE=/path/to/luigi/container/public/bundle.js bun run start
```

With the lab running, validate that the registry releases detached containers
over three runs of 60 switches:

```bash
PLUGIN_UI_LAB_EXPECT_LUIGI_CLEANUP=1 bun luigi-lifecycle.ts
```

To focus the benchmark on the two native renderers, set
`PLUGIN_UI_LAB_BENCH_MODES=mount,luigi`. The iframe-era results are archived
separately. A Luigi Web Component runs in the Console's browser realm and is
appropriate for trusted plugin releases.
