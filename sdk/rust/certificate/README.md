# spitzli-certificate

Tonic clients for the private Spitzli plugin contract `spitzli.provider.certificate.v1`.
The crate carries the complete Protobuf descriptor for its services. Building
it requires neither a local checkout of Spitzli nor a protoc installation.

```rust
use spitzli_certificate::CertificatesClient;
```

Use an authorized transport supplied by your host. This package grants no
access to a provider. The contract is defined in `contracts/spitzli/provider/certificate/v1/certificate.proto`.

Services: Certificates.
