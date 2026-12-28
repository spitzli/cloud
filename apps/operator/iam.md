# Installation IAM

Each Core database serves one installation. An authenticated identity from the configured staff organization can join only with an invitation for the verified email on that identity. After acceptance, the issuer and subject identify the member. Customer organizations, workspace roles and project grants never grant operator access. Operator membership does not enroll anyone as a customer. Customers still approve support viewer access separately.

## Working in the console

Open **IAM → Team & invitations → Invite operator**. Choose a verified staff address, role and optionally a membership end time in UTC. Review the effective permissions before creating the invitation with recent MFA. The recipient needs an account in the staff organization before accepting. The invitation does not provision an IdP user or send email.

Deliver the displayed join address and single-use code separately using approved channels. The code is shown once and valid for at most seven days. The join address contains no secrets. A renewed code replaces the previous one. Changing the invited role definition or removing the inviting owner's authority invalidates pending grants. A suspended member keeps assignments but has no access. Removal leaves the sign-in account intact.

**My access** shows the effective grants. Owners manage members, roles, groups and service tokens. Administrators do not have owner permissions. Specialized roles include support, finance, infrastructure and auditor. Group grants add to direct grants. Denials win. Only a direct permanent owner can manage IAM. At least one active owner must remain. Configure a second independently authenticated owner for recovery.

**Service accounts** issue a one-time bearer value with a maximum lifetime of 90 days. Each token is restricted to selected read-only projections under the private operator API. The billing projection contains the policy revision, enabled flag and grant count. Instance pages contain at most 50 entries. Rotation and removal invalidate the previous value. Provider connection credentials remain in their own deployment or plugin settings.

## Enabling IAM

1. Back up the entire dedicated database and installation configuration. Check the current staff list, staff organization, issuer, OIDC audience, client, customer admission and open viewer grants. Existing staff cannot use implicit customer admission after cutover. Ensure an independent customer login if applicable.
2. Verify the intended owner can complete a fresh MFA sign-in. Test using isolated accounts and the same OIDC configuration shape. Coordinate all replicas and suspend staff changes during the cutover. Do not mix old and new authorizers.
3. Apply migration 76. Grant the dedicated configuration role EXECUTE on `public.read_operator_iam()` even in legacy mode. For managed installations also grant EXECUTE on `public.change_operator_iam(text,text,jsonb,bigint,jsonb,text[],text,text,text)`. No table privileges or grants to application, worker or customer roles are needed.
4. Configure `operator_identity.iam_installation` as a stable nonzero decimal string. Configure the staff home claim and one explicitly approved initial subject. Supply the same issuer, audience, client ID and home claim to the initializer and running Core. With the configuration role run `server --config PATH operator-iam-init` once. The command inserts only into an empty installation. It never resets an existing owner.
5. Start the new Core with the same scope and the console with `operatorIam: true`. The Pachtify360 chart sets both flags from `spitzli.operator.iamInstallation`. Subsequent staff changes use the API. A missing policy or mismatched scope blocks startup. A legacy configuration cannot reopen a migrated database.
6. Verify owner login, restricted login, no access from customer sessions, revocation during a live session, audit entries, and service token rotation. Test direct Core calls independently of browser navigation. Check the private API reference in Scalar. Do not expose the private operator listener or provider loopback endpoints.

A rollback to a binary requiring an older schema needs the matching pre-cutover database and coordinated traffic stop. A Helm rollback alone cannot restore the database. If the sole owner's identity becomes unavailable, restore that identity through the staff IdP with verified recovery controls. Never overwrite the policy or add an unverified subject to the deployment to regain access.

## Interfaces and boundaries

The private REST contract is in [openapi.json](openapi.json). GET /v1/operator/me resolves permissions on every request. GET /v1/operator/iam returns the authorized projection and revision. POST /v1/operator/iam requires the quoted revision in If-Match, recent MFA in X-Spitzli-Step-Up and an active owner. POST /v1/operator/iam/accept uses the authenticated staff identity and a code in the body. Responses must never be logged. The IAM administration API is private REST and is not published as a customer SDK or Buf service.

The console checks every protected request with Core before calling local providers. Changes to provider credentials also require fresh MFA. Existing control-plugin transport entry points are checked in Core, and commands recheck access on dispatch. The provider tokens used by the console are privileged machine credentials, so access to the private pod remains a distinct trust boundary. IAM activity shows the last 200 changes. A separate database log records the revision, actor, action, timestamp and correlation ID. A successful write atomically invalidates viewer grants for users who lose the corresponding permission.
