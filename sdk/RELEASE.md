# Plugin SDK release runbook

## What moves together

The plugin SDK line has one version in `sdk/version.json`. All generated
npm clients, Rust crates, `@spitzli/plugin` and `@spitzli/sandbox` use this
version. Publishing the sandbox last lets its exact-version dependencies
resolve. Core, CLI and UI packages share the release version. Plugin implementation
repositories keep their own versions.

The generator uses checked-in contracts, never an unpinned network schema.
For a provider upgrade, review its contract changes, run Buf breaking checks
against the previous revision, regenerate and run the [checks](README.md).
The Stripe generator validates the source digest after removing the added
RPC documentation. The Billing v1 source came from cloud-plugin/billing
at 1ed1db705cc2bff4a7b4e5bc5a63e69812844285. Update requests.json from
that plugin's schema export when its actions change. Check legacy adapters
separately before claiming parity. Generated files do not activate a provider.

## Release automation

Use the [Core release runbook](../docs/release.md) to plan, publish or
resume a release. The **Core release** workflow runs by manual dispatch on
`main`. Its GitHub archive mode includes the SDK packages and CLI binaries.
Registry publication requires separate credentials and approval.

The **Plugin SDKs** workflow verifies generated code, packages, browser labs
and the native simulator. Core release calls it for the selected commit.
Set `SPITZLI_PLUGIN_SDK_CI=true` to also run it independently on main.
This verification workflow has no publishing jobs.

The local `bun run plugins:release plan` command analyzes SDK changes in
isolation. Its suggestion may differ from the coordinated release version.
Use the [plugin repository guide](ORG-RELEASE.md) for individual plugins.
