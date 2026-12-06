# Spitzli Project Status SDK

Install this package and the versioned `@spitzli/cloud-client` runtime from
their respective bundles. The caller needs an explicit project grant for
`example.projectstatus.v1.status.read` and an approved provider installation.
The operator can verify the artifact against the bundle's `SHA256SUMS`.

```ts
import { projectId } from '@spitzli/cloud-client';
import { grpcTransport } from '@spitzli/cloud-client/node';
import { projectStatus } from '@spitzli/project-status-client';

const transport = grpcTransport({ target, accessToken });
try {
  const result = await projectStatus(transport).get(projectId(project));
  console.log(result.status);
} finally {
  transport.close();
}
```

The same package accepts the transport returned by `connectBrowser` from
`@spitzli/cloud-client/browser`. The bundle contains the descriptor, manifest,
Protobuf sources and the REST, gRPC, WebSocket and MCP reference in
`docs/reference.json`.
