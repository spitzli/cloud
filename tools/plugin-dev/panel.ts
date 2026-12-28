import {
  fromJsonString,
  toJson,
  type DescMethod,
  type DescMethodUnary,
  type DescMethodStreaming,
  type Message,
} from '@bufbuild/protobuf';
import { createConnectTransport } from '@connectrpc/connect-web';
import { createClient } from '@connectrpc/connect';
import { VirtualMachines } from '@spitzli/hetzner';
import { services } from '../../packages/sandbox/src/services.js';
import type { Entry } from './organization.js';
import { example } from './examples.js';
export const json = (data: unknown) => JSON.stringify(data, null, 2);
export const labels: Record<string, string> = {
  hetzner: 'Hetzner Cloud',
  cloudflare: 'Cloudflare',
  r2: 'Cloudflare R2',
  'hetzner-dns': 'Hetzner DNS',
  zitadel: 'ZITADEL',
  'dedicated-vm': 'Dedicated VM',
  'object-storage': 'Object Storage',
  'github-repository': 'GitHub Repository',
  rabbitmq: 'RabbitMQ',
  postgres: 'PostgreSQL',
  buildkit: 'BuildKit',
  'app-domains': 'App Domains',
  'lumaserv-compute': 'LUMASERV Compute',
};
export const title = (key: string) =>
  labels[key] ??
  key
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
export type State = {
  key: string;
  entries: Entry[];
  grpc?: string;
  scope: import('@spitzli/plugin').PluginScope;
  mode: string;
  plugins: string[];
  scenario: string;
  scenarios: string[];
  methods: string[];
  actions: { name: string; sample: object }[];
  events: { method: string; code: number; durationMs: number }[];
};
export type Operation = { name: string; rpc?: DescMethod; sample: object };

export type Client = ReturnType<typeof createConnectTransport>;
export function connect(baseUrl: string) {
  return createConnectTransport({ baseUrl });
}

export async function listProfiles(transport: Client, signal: AbortSignal) {
  return (await createClient(VirtualMachines, transport).listProfiles({}, { signal })).profiles;
}

export function methods(state: State): Operation[] {
  const operations: Operation[] = state.actions.map((a) => ({ ...a }));
  const descriptors = services[state.key as keyof typeof services] ?? [];
  for (const service of descriptors) {
    for (const rpc of service.methods) {
      if (state.methods.includes(service.typeName + '/' + rpc.name)) {
        operations.push({
          rpc,
          name: service.name + '.' + rpc.name,
          sample: example(rpc, state.scope.id ?? '42'),
        });
      }
    }
  }
  return operations;
}

export function selectedMethod(key: string, operations: Operation[], requested?: string | null) {
  const preferred = (
    {
      hetzner: 'listProfiles',
      stripe: 'listProducts',
      billing: 'snapshot',
      cloudflare: 'listRecords',
      r2: 'listBuckets',
      zitadel: 'listOrganizations',
    } as Record<string, string>
  )[key];
  return (
    operations.find((op) => op.name === requested) ??
    operations.find((op) => op.rpc?.localName === preferred) ??
    operations[0]
  );
}

export function snippet(op: Operation, input: string, baseUrl: string, state: State, node: boolean) {
  const m = op.rpc;
  const code = m
    ? [
        'import { ' + m.parent.name + ' } from "@spitzli/' + state.key + '";',
        'import { createClient } from "@connectrpc/connect";',
        'import { createConnectTransport } from "@connectrpc/connect-web";',
        'import { fromJsonString } from "@bufbuild/protobuf";',
        'const transport = createConnectTransport({ baseUrl: "' + baseUrl + '" });',
        'const client = createClient(' + m.parent.name + ', transport);',
        'const request = ' +
          (m.input.typeName === 'spitzli.billing.v1.Request'
            ? '{ inputJson: new TextEncoder().encode(' + JSON.stringify(input) + ') }'
            : 'fromJsonString(' +
              m.parent.name +
              '.method.' +
              m.localName +
              '.input, ' +
              JSON.stringify(input) +
              ')') +
          ';',
        m.methodKind === 'unary'
          ? 'const response = await client.' + m.localName + '(request);'
          : 'for await (const item of client.' + m.localName + '(request)) console.log(item);',
      ]
    : [
        'const response = await fetch("' + baseUrl + '/__actions/' + op.name + '", {',
        '  method: "POST", headers: { "Content-Type": "application/json", "X-Sandbox-Action": "invoke" },',
        '  body: ' + JSON.stringify(input),
        '});',
      ];
  if (m && node) {
    const client = m.parent.name[0]!.toLowerCase() + m.parent.name.slice(1);
    code.splice(1, 2, 'import { createClients } from "@spitzli/' + state.key + '/node";');
    code.splice(3, 2, 'const client = createClients({baseUrl:"' + state.grpc + '"}).' + client + ';');
  }
  return code.join('\n');
}
function decode(m: DescMethod, value: Message) {
  if (
    m.output.typeName === 'spitzli.billing.v1.Response' &&
    'resultJson' in value &&
    value.resultJson instanceof Uint8Array
  )
    return JSON.parse(new TextDecoder().decode(value.resultJson)) as unknown;
  return toJson(m.output, value);
}
export async function invoke(
  op: Operation,
  input: string,
  prefix: string,
  transport: Client,
  signal: AbortSignal,
) {
  const value: unknown = JSON.parse(input);
  const m = op.rpc;
  if (!m) {
    const res = await fetch(prefix + '/__actions/' + op.name, {
      method: 'POST',
      headers: { 'X-Sandbox-Action': 'invoke', 'Content-Type': 'application/json' },
      body: input,
      signal,
    });
    if (!res.ok && !res.headers.get('content-type')?.includes('json')) throw Error('HTTP ' + res.status);
    const raw = await res.text();
    if (!raw) throw Error('HTTP ' + res.status);
    const body = JSON.parse(raw) as unknown;
    if (!res.ok) throw Error(json(body));
    return body;
  }
  const msg =
    m.input.typeName === 'spitzli.billing.v1.Request'
      ? { inputJson: new TextEncoder().encode(json(value)) }
      : fromJsonString(m.input, input);
  if (m.methodKind === 'unary')
    return decode(m, (await transport.unary(m as DescMethodUnary, signal, 12000, undefined, msg)).message);
  const stream = await transport.stream(
    m as DescMethodStreaming,
    signal,
    12000,
    undefined,
    (async function* () {
      yield await Promise.resolve(msg);
    })(),
  );
  const rows: unknown[] = [];
  for await (const row of stream.message) rows.push(decode(m, row));
  return rows;
}
