# Spitzli Cloud Rust SDK

Generated Prost messages and Tonic clients for the public Cloud v1 gRPC API.
This crate builds with the Protobuf schema packaged in `schema/spitzli/cloud/v1/cloud.proto`.
In the Core checkout, `just contracts-generate` refreshes this copy and
`just contracts-check` rejects drift from the canonical public contract.

Install from a matching source checkout with a Cargo path dependency on
`crates/cloud-sdk` or to that path in the extracted `just bundle` archive.
Build a standalone crate archive with
`cargo package --locked -p spitzli-cloud-sdk`.

```rust
use spitzli_cloud_sdk::{Client, v1::{ListAppsRequest, ProjectId}};
use std::time::Duration;

async fn list(endpoint: &str, access_token: &str, project: String)
    -> Result<(), Box<dyn std::error::Error>>
{
    let sdk = Client::connect(endpoint, access_token, None).await?;
    let request = sdk.request(ListAppsRequest {
        project: Some(ProjectId { value: project }),
        ..Default::default()
    }, Duration::from_secs(8), None)?;
    let page = sdk.apps().list_apps(request).await?.into_inner();
    println!("{} apps on this page", page.apps.len());
    Ok(())
}
```

Use the TLS origin of the Core gRPC listener. The client also supports a custom
CA and explicit HTTP loopback IPs for development. Calls take a product access
token and optional idempotency key. For writes, retain the original key across
retries with the same input. Decode Core error details with
`spitzli_cloud_sdk::failure`. To reconnect an operation stream, send the last
cursor consumed by the application.
