# spitzli-project-status

Tonic clients for the private Spitzli plugin contract `example.projectstatus.v1`.
The crate carries the complete Protobuf descriptor for its services. Building
it requires neither a local checkout of Spitzli nor a protoc installation.

```rust
use spitzli_project_status::ProjectStatusClient;
```

Use an authorized transport supplied by your host. This package grants no
access to a provider. The contract is defined in `contracts/example/projectstatus/v1/project_status.proto`.

Services: ProjectStatus.
