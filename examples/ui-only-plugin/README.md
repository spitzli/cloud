# Release checklist

This project tool runs entirely in the browser. The checklist is local to the
page. It uses `@spitzli/ui` for its controls, theme and project-context bridge.

From the Cloud workspace, run:

```sh
bun install --frozen-lockfile
bun examples/ui-only-plugin/build.ts /tmp/release-checklist
```

The build produces `manifest.json` and the digest-pinned `index.html`. Use the
manifest path when registering the release in the Console. Enable the
installation for the projects that should see the tool. Open **Release checklist**
in a project's tools.
