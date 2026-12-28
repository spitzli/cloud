# spitzli-plugin-control

Tonic clients for the private Spitzli plugin contract `spitzli.plugin.control.v1`.
The crate carries the complete Protobuf descriptor for its services. Building
it requires neither a local checkout of Spitzli nor a protoc installation.

```rust
use spitzli_plugin_control::PluginControlClient;
```

Use an authorized transport supplied by your host. This package grants no
access to a provider. The contract is defined in `contracts/spitzli/plugin/control/v1/control.proto`.

Services: PluginControl, PluginAction.
