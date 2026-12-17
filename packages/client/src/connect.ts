import { createClient } from '@connectrpc/connect';
import { createConnectTransport, createGrpcWebTransport, type ConnectTransportOptions } from '@connectrpc/connect-web';
import { Iam } from './gen/spitzli/iam/v1/iam_pb.js';
import { Apps, Operations } from './gen/spitzli/cloud/v1/cloud_pb.js';

export { Code, ConnectError, type CallOptions } from '@connectrpc/connect';

type ConnectFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type ConnectClientOptions = Omit<ConnectTransportOptions, 'baseUrl' | 'fetch'> & {
  fetch?: ConnectFetch;
  protocol?: "connect" | "grpc-web";
};

/** Call the public Cloud RPCs with a browser-compatible Connect transport. */
export function connectClient(baseUrl: string, options: ConnectClientOptions = {}) {
  // Connect calls fetch as a function. Do not require runtime extensions such
  // as Bun.fetch.preconnect from an injected implementation.
  const { protocol, ...settings } = options;
  const transportOptions = { ...settings, baseUrl, fetch: settings.fetch as typeof fetch | undefined };
  const transport = protocol === "grpc-web"
    ? createGrpcWebTransport(transportOptions)
    : createConnectTransport(transportOptions);
  return {
    apps: createClient(Apps, transport),
    operations: createClient(Operations, transport),
    iam: createClient(Iam, transport),
  };
}
