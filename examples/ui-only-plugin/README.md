# Release checklist

This project tool runs entirely in the browser. The checklist is local to the
page. It uses Svelte 5 for rendering, `@spitzli/ui` for controls and
`@spitzli/ui/plugin` for the project-context bridge.

From the Cloud workspace, run:

```sh
bun install --frozen-lockfile
bun examples/ui-only-plugin/build.ts /tmp/release-checklist
```

The build produces `manifest.json` and the digest-pinned `index.html`. Use the
manifest path when registering the release in the Console. Enable the
installation for the projects that should see the tool. Open **Release checklist**
in a project's tools.

To start a new UI-only plugin, copy this directory and update the package name,
plugin ID, title and contribution in `build.ts`. Put your page in
`ReleaseChecklist.svelte` and update `page.ts` if you rename it. Outside the
workspace, pin `@spitzli/ui` to the version accepted by the host or use the
package extracted from `just bundle`.

Bun compiles the page to one script. Use the shared `spitzli-*` styles and
primitives. The host gives the page a scoped project context over the bridge,
and the sandbox blocks direct network access. Backend plugins can also expose
declarative tools and settings through their existing manifest contract.
