import { readFileSync } from 'node:fs';
import { client, projectId } from '@spitzli/cloud-client';
import { grpcTransport } from '@spitzli/cloud-client/node';

export function setting(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing sandbox setting ${name}`);
  return value;
}

export const hasSandbox = Boolean(process.env.TEST_ORIGIN);
export function remote(token = setting('TEST_TOKEN')) {
  const transport = grpcTransport({
    target: setting('TEST_GRPC_TLS'),
    rootCertificate: readFileSync(setting('TEST_CA')),
    accessToken: () => token,
  });
  return { cloud: client(transport), transport };
}
export const project = () => projectId(setting('TEST_PROJECT'));
export const image = 'registry.example/hello@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const apiHeaders = (token = setting('TEST_TOKEN')) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

export async function request(path: string, init?: RequestInit) {
  return fetch(setting('TEST_ORIGIN') + path, { ...init, tls: { ca: readFileSync(setting('TEST_CA'), 'utf8') } });
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Expected JSON object');
  return Object.fromEntries(Object.entries(value));
}

const version = '2026-07-28';
export const rpcMeta = {
  'io.modelcontextprotocol/protocolVersion': version,
  'io.modelcontextprotocol/clientInfo': { name: 'independent-test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

export async function mcp(method: string, params: Record<string, unknown>, token = setting('TEST_MCP_TOKEN'), protocol = version) {
  const headers: Record<string, string> = {
    ...apiHeaders(token), accept: 'application/json, text/event-stream',
    'mcp-protocol-version': protocol, 'mcp-method': method,
  };
  const name = params.name ?? params.uri;
  if (typeof name === 'string') headers['mcp-name'] = name;
  return request('/mcp', {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {
      ...params, _meta: { ...rpcMeta, 'io.modelcontextprotocol/protocolVersion': protocol },
    } }),
  });
}

export async function result(response: Response) {
  const payload: unknown = await response.json();
  if (!response.ok) throw new Error(`MCP HTTP ${response.status}: ${JSON.stringify(payload)}`);
  const body = asRecord(payload);
  if (body.error) throw new Error(`MCP RPC failure: ${JSON.stringify(body.error)}`);
  return asRecord(body.result);
}

export async function tool(name: string, args: Record<string, unknown>, token?: string) {
  return result(await mcp('tools/call', { name, arguments: args }, token));
}
