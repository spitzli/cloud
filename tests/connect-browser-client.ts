import { equals, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { AppSchema, OperationState, ResourceState, FailureCode, FailureSchema } from '@spitzli/cloud/proto';
import { Code, ConnectError, connectClient } from '@spitzli/cloud';

export async function provisionWithConnect(args: {
  baseUrl: string;
  restOrigin: string;
  token: string;
  outsiderToken: string;
  project: string;
  key: string;
  image: string;
}) {
  const cloud = connectClient(args.baseUrl);
  const headers = { authorization: `Bearer ${args.token}` };
  const project = { value: args.project };
  const signal = AbortSignal.timeout(15_000);
  const input = { project, name: 'sdk-browser-connect', image: args.image };
  const write = { signal, headers: { ...headers, 'idempotency-key': args.key } };
  const receipt = await cloud.apps.createApp(input, write);
  const replay = await cloud.apps.createApp(input, write);
  if (!receipt.app || !receipt.operation || receipt.operation.value !== replay.operation?.value) {
    throw new Error('Connect mutation did not return a stable operation receipt');
  }
  const cursors: number[] = [];
  let state = OperationState.UNSPECIFIED;
  for await (const event of cloud.operations.watchEvents({ project, operation: receipt.operation }, { headers, signal })) {
    cursors.push(event.cursor);
    state = event.operation?.state ?? OperationState.UNSPECIFIED;
  }
  const app = await cloud.apps.getApp({ project, app: receipt.app }, { headers, signal });
  const rest = await fetch(`${args.restOrigin}/v1/projects/${args.project}/apps/${receipt.app.value}`, { headers, signal });
  const restBody = await rest.json() as JsonValue;
  const restMatches = rest.ok && equals(AppSchema, app, fromJson(AppSchema, restBody));
  const grpcWeb = connectClient(args.baseUrl, { protocol: "grpc-web" }).apps;
  const grpcWebApp = await grpcWeb.getApp({ project, app: receipt.app }, { headers, signal });
  const grpcWebMatches = equals(AppSchema, app, grpcWebApp);
  let denied = false;
  try {
    await cloud.apps.getApp({ project, app: receipt.app }, {
      headers: { authorization: `Bearer ${args.outsiderToken}` },
      signal,
    });
  } catch (error) {
    denied = error instanceof ConnectError && error.code === Code.PermissionDenied &&
      error.findDetails(FailureSchema).some(detail => detail.code === FailureCode.FORBIDDEN);
  }
  return { cursors, state, appReady: app.state === ResourceState.READY, denied, restMatches, grpcWebMatches };
}

Object.assign(globalThis, { provisionWithConnect });
