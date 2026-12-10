---
name: spitzli-sdk-maintenance
description: Maintain Spitzli Cloud API contracts, generated TypeScript SDK output, handwritten client helpers, transport parity and public SDK documentation. Use when changing contracts, SDK exports, API methods, transport behavior or SDK generation and packaging.
---

# Spitzli SDK maintenance

Start with the Spitzli vault context and inspect the current package exports,
generator and callers. This skill applies to SDK-related work in this repository.

## Sources and generated output

- Public Protobuf lives in `contracts/spitzli/cloud/v1/`. The method catalog
  and REST mapping live in `contracts/bindings.json` and `contracts/http.json`.
- `tools/contracts.mjs` generates `packages/client/src/gen/` and public
  reference artifacts. Edit their sources and regenerate with
  `just contracts-generate`. Avoid manual edits to generated output.
- `packages/client/src/index.ts`, `connect.ts`, `node.ts`, `browser.ts`
  and `grpc-error.ts` are handwritten. Keep their helpers and public exports
  aligned with the contracts. Connect builds typed RPC clients from generated
  service descriptors, but the package as a whole contains manual code.
- The package is `@spitzli/cloud`. Its root exports the fetch-compatible
  Connect client. Native Node gRPC is exposed through `@spitzli/cloud/node`.
  Inspect `package.json` before relying on any other subpath.
- Buf publication and generated files in the local checkout are separate
  deliverables. Check the published schema revision before claiming it is
  synchronized. A bundle built locally is distinct from a published package.

## Change workflow

1. Trace the affected method through its Protobuf, bindings, server handler,
   generated descriptors and handwritten helpers. Search imports in Console,
   tests, extension SDK generation and examples before changing names or exports.
2. Keep user-visible IDs lossless as decimal strings. Preserve cancellation,
   timeouts, authentication headers, idempotency metadata, typed failures and
   streaming cursors through affected transports.
3. Keep Node-only imports in the Node entry point. Check the browser entry
   with the real bundler/browser test when changing the module graph.
4. Regenerate after source changes, review the generated diff, then run
   `just contracts-check docs-check` and `bun run typecheck`.
5. Run checks proportional to the change:
   - SDK helper changes: relevant SDK unit tests.
   - Public transport or streaming changes: `just test-api`.
   - Package/export changes: `just bundle` and inspect the compiled export paths.
   - Extension SDK/manifest changes: `just test-extension-sdk`.
   - Operator/Console plugin configuration changes: `just test-config`.
   Run `just check` when the repository-wide change requires it.
6. Verify newly added methods appear on the intended generated client. Update
   manual wrappers only where the package's public API promises those helpers.
   Avoid inventing a second hand-maintained catalog of RPC methods.

## Documentation and completion

Public docs are in the separate `spitzli/docs` checkout. Update affected SDK
examples, installation instructions and protocol availability from actual
evidence. Public references contain customer routes. Operator references stay
behind the operator authentication boundary.

Use the docs repository's own instructions for validation and publication.
Store architectural decisions and acceptance evidence in the Spitzli vault.
Report the tested scope, generated/manual split, and any outstanding publication
or deployment step accurately. This skill does not itself authorize a release,
infrastructure change or external message.
