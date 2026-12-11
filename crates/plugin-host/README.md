# Spitzli plugin host

The shared Rust host runs generated Tonic services and Axum health and
readiness routes on one private loopback listener. The host checks a
Core-to-plugin credential before dispatching gRPC. Plugin handlers still
validate their request payload, context and any domain-specific constraints.
Core authorizes the user's project action before calling the backend.

Register each generated service with a request size limit. The host supports
HTTP/1.1 probes at `/healthz` and `/readyz` and native HTTP/2 gRPC. Shutdown on
SIGTERM or Ctrl-C drains the listener with a bounded deadline. For isolated
network transport, place the host behind a private authenticated proxy until
the host supports a separately qualified remote TLS configuration.

See the [Project Status provider](../../examples/m5-project-status/provider/src/main.rs)
for the first implementation and `just test-extension-sdk` for its Core,
generated SDK and CLI qualification.
