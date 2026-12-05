# Spitzli Cloud API

Version 0.1.0. MCP 2026-07-28. WebSocket subprotocol `spitzli.cloud.v1`.

[OpenAPI](openapi.json) · [AsyncAPI](asyncapi.json) · [MCP tools](mcp.json) · [Synthetic requests](examples.json)

| Binary gRPC method | HTTP | WebSocket | MCP | Permission |
|---|---|---|---|---|
| /spitzli.cloud.v1.Apps/CreateApp | POST /v1/projects/{project}/apps | apps.v1.create | apps_v1_create | apps.create |
| /spitzli.cloud.v1.Apps/GetApp | GET /v1/projects/{project}/apps/{app} | apps.v1.get | apps_v1_get | apps.read |
| /spitzli.cloud.v1.Apps/UpdateApp | PUT /v1/projects/{project}/apps/{app} | apps.v1.update | apps_v1_update | apps.update |
| /spitzli.cloud.v1.Apps/DeleteApp | DELETE /v1/projects/{project}/apps/{app} | apps.v1.delete | apps_v1_delete | apps.delete |
| /spitzli.cloud.v1.Operations/GetOperation | GET /v1/projects/{project}/operations/{operation} | operations.v1.get | operations_v1_get | apps.read |
| /spitzli.cloud.v1.Operations/ListEvents | GET /v1/projects/{project}/operations/{operation}/events | operations.v1.events | operations_v1_events | apps.read |

Use `Operations.WatchEvents` for gRPC streaming and `operations.v1.watch` for WebSocket streaming. Both use the same cursor as the replay endpoints.

### Apps.CreateApp

Reserve quota and accept an app provisioning operation.

### Apps.GetApp

Read an app's desired and observed state.

### Apps.UpdateApp

Replace the desired image and replica count for the expected generation.

### Apps.DeleteApp

Delete an app at its expected generation.

### Operations.GetOperation

Read a durable operation result and attempt count.

### Operations.ListEvents

Replay up to 32 events after an operation cursor.
