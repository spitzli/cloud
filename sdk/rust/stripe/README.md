# spitzli-stripe

Tonic clients for the private Spitzli plugin contract `spitzli.billing.v1, spitzli.stripe.v1`.
The crate carries the complete Protobuf descriptor for its services. Building
it requires neither a local checkout of Spitzli nor a protoc installation.

```rust
use spitzli_stripe::PaymentClient;
```

Use an authorized transport supplied by your host. This package grants no
access to a provider. The contract is defined in `contracts/spitzli/billing/v1/billing.proto, contracts/spitzli/stripe/v1/stripe.proto`.

Services: Payment, Billing.
