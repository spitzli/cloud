# Cache contract

`cache-contract` is the Rust interface for disposable byte values with a TTL.
Callers choose key namespaces, size limits and data validation. Implementations
return a miss on expiry, oversized data or an unavailable backend.

Core assembles the Memory or Dragonfly adapter from the installation's
`cache` configuration. The identity verifier uses this contract for issuer
signing keys. Durable IAM state, operation leases and one-shot WebSocket tickets
use the control-plane storage contract.
