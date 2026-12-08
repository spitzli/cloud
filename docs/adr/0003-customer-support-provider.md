# ADR 0003 · Authenticated customer support

**Status — Chatwoot selected.** The opt-in provider is approved as the first
support implementation. Integration awaits the verified widget inbox and
sanitized credential handoff. Public activation has separate release gates.

## Decision

Use self-hosted Chatwoot as the first optional support provider. Chatwoot owns
conversations, messages, attachments and agent workflows. Core owns the
canonical principal and authorization. The Console owns the support entry,
the session lifecycle and fallback links. Support availability has no bearing
on Core health, sign-in or deployment.

Phase A offers a **personal support inbox** linked to the signed-in Cloud
account. Its identifier and conversation history remain personal when users
switch workspaces. The MVP passes no workspace or project attributes and
provides no shared workspace history. The Console labels the entry as personal
support. Phase B evaluates an explicitly authorized Cloud support portal for
personal or workspace cases.

Select the implementation through optional server-side configuration. Keep
the typed support contract and authorization in the Core application layer.
Place the Chatwoot implementation in `providers/chatwoot`. The adapter owns
Chatwoot configuration, signing, SDK bootstrap details and any later provider
HTTP calls. The Console obtains an authorized launch response through its
server-side session path just before opening support. Add typed provider
operations as the product needs them. A replacement provider would obtain
its own identities and manage its own conversations. Migration or export of
existing cases needs a separate data and retention decision.

## Evidence and dependency

Infra's evaluation configuration pins Chatwoot CE `v4.20.3` by image digest and
Helm chart `2.0.29`. The evaluation uses `https://support.spitzli.cloud`
on the private management access path. The deployment and outstanding
handoff checks are tracked in `spitzli/infra`, `docs/chatwoot-eval.md`.
The verified widget inbox and public customer access have separate gates.

Chatwoot documents website widget identification with an HMAC-SHA256 of the
exact `identifier`, encoded as hex in `identifier_hash`. The pinned tag has
the identity verifier on the widget contact path and a browser SDK reset
operation. The HMAC authenticates an identifier at the inbox. It lacks
Cloud membership, expiration and session-revocation semantics. Treat the
proof as a sensitive, potentially reusable credential. Verify observed
session and history behavior on the configured inbox before enabling it.
Chatwoot's Contact Identity behavior differs across channels, so the public
Client API for API inboxes and the Website widget are separate contracts to
qualify. Staff SSO and edition-specific automation, SLA and help center
capabilities require their own confirmation. [Identity validation guide](https://app.chatwoot.com/hc/user-guide/articles/1677587479-how-to-enable-identity-validation-in-chatwoot) ·
[Contact identity](https://www.chatwoot.com/hc/user-guide/articles/1782283175-understanding-contact-identity-and-identity-validation-in-chatwoot) ·
[Pinned widget contact controller](https://github.com/chatwoot/chatwoot/blob/v4.20.3/app/controllers/api/v1/widget/contacts_controller.rb) ·
[Pinned widget SDK](https://github.com/chatwoot/chatwoot/blob/v4.20.3/app/javascript/entrypoints/sdk.js) ·
[API families](https://developers.chatwoot.com/api-reference/introduction) ·
[Self-hosted editions](https://www.chatwoot.com/pricing/self-hosted-plans)

## Phase A · Launch and identity

- Require the existing account-audience verification, including the
  configured client, a fresh accepted UserInfo response and a Core-bound
  principal. Validate the selected provider's behavior after session
  revocation. Today the small Console's GitHub and build views use the
  product API audience. Wire the account session before enabling this route.
- Bind a stable opaque identifier to the Core principal and support
  environment. Preserve the binding when that principal links another
  identity provider. Define provider contact unlink, erasure and identifier
  retention before enabling the feature. An email address, provider subject
  or mutable widget attribute cannot serve as the binding.
- Use a dedicated Chatwoot website inbox with identity validation enabled and
  keep its signing key in a private backend secret file. Accept no candidate
  contact, tenant or project identifiers from the browser. Serve the
  authorized widget identity only on deliberate launch. Apply same-origin
  checks, `no-store`, a bounded request and per-principal rate limits.
  Redact contact identifiers and proofs from logs while retaining request
  correlation and a coarse outcome. The browser receives the proof for its
  own account and the public inbox token.
- Load only after login and a support action. Evaluate a separate browser
  origin for the widget so provider JavaScript cannot read or act on
  authenticated Console pages. Scope script, iframe and network rules to
  the launch surface. Verify exact origin/source checks on any cross-origin
  messages. Reset and tear down the widget on logout or account change,
  including across tabs. A workspace switch leaves personal identity
  unchanged. Withhold history unless the provider confirms the current
  identity, and fall back when identity confirmation, storage, network
  access or reset cannot be verified.
- Keep the feature opt-in and retain an independently verified support link
  or email fallback. Exercise denial and recovery with a blocked script,
  stalled provider, third-party storage restrictions and a switch between
  two accounts in the same browser. Validate safe attachments before
  allowing uploads. Transfer no resource contents or credentials
  automatically. Publish the scoped privacy and retention notices before
  release.

## Phase B · Native support portal, deferred

Evaluate the measured need for a native portal and test the pinned API
families for customer messages, list/get/reply, pagination, close/reopen and
attachment downloads. Use narrowly typed server-side provider calls and
store minimal durable owner and provider references. For workspace cases,
authorize Cedar actions for explicitly assigned roles and check live
membership and ownership on every request. Resource links require separate
authorization. Keep agent-only messages and private attachments out of
customer responses. Use the same authorization on lists, guessed IDs and
downloads.

Qualify stable external identifiers and recovery after ambiguous writes;
only retry when it is safe to reconcile or deduplicate. Add event webhooks
only for a proven need and after checking pin-specific authentication,
rotation, replay protection and idempotent ordering. Use private ingress
with approved authentication or provider reconciliation when an event
channel lacks verified signing. Retention and deletion stay with Chatwoot,
with Core preserving the minimum mapping and audit records required by the
product.

## Acceptance before Phase A activation

- Receive the evaluation origin and pinned deployment evidence, public inbox
  token, reference to the signing key, proof that mandatory identity
  validation works, and an independently reachable verified fallback. Obtain
  the owner and runbooks for rotation, retention, privacy and incidents.
- Demonstrate successful agent reply and browser reload with the right
  history, then prove two users, forged proof, stale browser state, logout,
  account change, workspace switch and revoked login cannot disclose the
  wrong history or obtain fresh proof. Characterize reuse of previously
  issued proof and require an acceptable personal-support policy before
  release. Verify unsigned sessions cannot obtain identified history.
- Verify that the feature flag denies new launches, credential material is
  absent from logs and cache, and a provider outage leaves Console, Core API
  and independent fallback usable. Add a deterministic local provider
  fixture, then qualify the actual pinned instance and browser behavior.
