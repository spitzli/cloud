# spitzli-billing

Tonic clients for the private Spitzli plugin contract `spitzli.billing.v1`.
The crate carries the complete Protobuf descriptor for its services. Building
it requires neither a local checkout of Spitzli nor a protoc installation.

```rust
use spitzli_billing::BillingClient;
```

Use an authorized transport supplied by your host. This package grants no
access to a provider. The contract is defined in `contracts/spitzli/billing/v1/billing.proto`.

Services: Billing, Metering, Entitlements, Invoicing.
