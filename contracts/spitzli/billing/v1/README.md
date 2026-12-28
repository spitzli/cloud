# Private billing contract v1

The [Protobuf services](billing.proto) and [input schemas](requests.json)
describe 19 private actions. Each RPC maps to one action. Convert its method
name to snake_case. The payload is a UTF-8 JSON object. The Rust service
validates that object through the types used to produce the schemas.
The public customer API and public TypeScript client expose no operator
actions. The independent Rust plugin has REST, WSS, gRPC and MCP adapters.

## Operator deployment

Use a private PostgreSQL database for Billing and another for Core. Apply
Core migration 0074 with the existing migration runner. Grant only the
installation configuration role the additional functions.

```sql
GRANT EXECUTE ON FUNCTION read_billing_policy(),
  change_billing_policy(bigint,jsonb,text),
  persist_billing_decision(bigint,bigint,text,jsonb) TO sandbox_config;
```

Replace the example role with the actual configuration role. For config-serve
set CLOUD_BILLING_ADDRESS to the Billing loopback socket, for example
127.0.0.1:8792. Set CLOUD_BILLING_INSTALLATION to its canonical decimal ID.
CLOUD_BILLING_TOKEN_FILE references a private regular file owned by the
service user. It holds the same gateway credential as Billing. Keep the
standalone operator credential separate. Omit the entire binding to leave
Billing uninstalled. See [admission and dependencies](../../plugin/control/README.md)
for CLOUD_BILLING_DEPENDENCIES_FILE. Select only independently approved
providers. Check manifests, feature names, release and contract versions
before enabling any adapter. The optional change_plan capability allows
a remote provider to accept a plan change. Without it only internal invoice
subscriptions can switch tariffs.

The operator never forwards a staff token or unverified caller headers to
Billing. The private gateway verifies named staff, the installation action
and the selected provider. It issues a separate, action-scoped context
with a 90-second lifetime. Billing revalidates the credential, context and
operation ID. The direct Billing token is privileged and bypasses the Core
gateway. It belongs to the installation operator only.

## Policy and quotas

GET /v1/operator/billing/policy returns revision, policy and ETag. Initial
policy is null. PUT accepts the following document, a current If-Match ETag
and a fresh x-spitzli-step-up proof in addition to the authorized operator
access token. Use the existing operator login flow. Choose the installation
ID, actions and grants explicitly. Add actions only when required.

```json
{
  "enabled": true,
  "installation_id": "123",
  "actions": ["describe","snapshot","configure","entitlement"],
  "grants": [{
    "subscription":"33","account":"10001",
    "scope":"project","scope_id":"42",
    "offer":"storage","offer_revision":1,"limits":{"apps":2}
  }]
}
```

POST /v1/operator/billing/{action} calls Billing. Describe and snapshot take
an empty object. Only the result of entitlement is a Core policy decision.
Subscription results and provider state by themselves are insufficient.
The decision checks account, scope, target ID, immutable offer revision,
status, expiry and limits. It clamps quantities to the approved values.

With an active project grant containing apps, Core checks the cached decision
at reservation time inside the existing database transaction. A positive
decision permits at most the lower of the approved quantity, plan quantity
and existing project quota. A missing, negative or expired decision blocks
additional app reservations. Only one apps grant is allowed per project.
A new policy revision invalidates previous decisions. Core refreshes these
bindings every 30 seconds. The database lease lasts at most 120 seconds
and ends earlier if provider evidence expires. An explicit entitlement call
also updates this lease. Billing uses a separate 15-minute payment evidence
lease. Configure periodic reconciliation to renew it. Revocation is bounded
by polling and lease expiry, not instantaneous.

The gate never deletes or stops existing applications. Disabling the policy
or removing the grant leaves the existing project quota in force. To suspend
paid access, keep the grant active and suspend the billing account. Removing
an integration before deactivating its policy causes managed admissions to
fail closed after the lease expires. Other metric names are available in the
decision for provider-specific enforcement. Only project apps have a resource
reservation hook here.

## Updating the contract

Update the service definitions and the standalone copy together. Regenerate
requests.json from the Billing checkout using the export_contract example,
review the diff and run tests/contract.py against this Core checkout.
Run the operator, plugin, PostgreSQL and transport tests before deployment.
Keep customer credentials and session URLs out of documentation and logs.
