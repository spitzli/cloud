# spitzli-notification

Tonic clients for the private Spitzli plugin contract `spitzli.provider.notification.v1`.
The crate carries the complete Protobuf descriptor for its services. Building
it requires neither a local checkout of Spitzli nor a protoc installation.

```rust
use spitzli_notification::NotificationsClient;
```

Use an authorized transport supplied by your host. This package grants no
access to a provider. The contract is defined in `contracts/spitzli/provider/notification/v1/notification.proto`.

Services: Notifications.
