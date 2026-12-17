import assert from 'node:assert/strict';
import { connect, type IncomingHttpHeaders } from 'node:http2';
import { websocketProtocol } from '../packages/client/src/gen/catalog';
import { asRecord } from '../tests/client';
import type { ExtensionContext } from './extension-evidence';

export function socketEvent<K extends keyof WebSocketEventMap>(socket: WebSocket, type: K): Promise<WebSocketEventMap[K]> {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const timer = setTimeout(() => { listeners.abort(); reject(new Error(`WebSocket ${type} timed out`)); }, 8_000);
    socket.addEventListener(type, event => { clearTimeout(timer); listeners.abort(); resolve(event); }, { signal: listeners.signal });
    socket.addEventListener('error', () => { clearTimeout(timer); listeners.abort(); reject(new Error('WebSocket failed')); }, { signal: listeners.signal });
  });
}

export async function openExtensionSocket(ctx: Pick<ExtensionContext, 'origin' | 'ca' | 'token'>) {
  const ticket = await fetch(`${ctx.origin}/v1/socket-ticket`, { method: 'POST', tls: { ca: ctx.ca },
    headers: { origin: ctx.origin, authorization: `Bearer ${ctx.token}` } });
  assert(ticket.ok);
  const socketTicket = asRecord(await ticket.json()).ticket;
  assert(typeof socketTicket === 'string');
  const url = new URL('/v1/socket', ctx.origin);
  url.protocol = 'wss:';
  const BunWebSocket = WebSocket as typeof WebSocket & { new(url: URL, options: Bun.WebSocketOptions): WebSocket };
  const socket = new BunWebSocket(url, {
    protocols: [websocketProtocol, `ticket.${socketTicket}`],
    headers: { origin: ctx.origin }, tls: { ca: ctx.ca },
  });
  await socketEvent(socket, 'open');
  return { socket, ticket: socketTicket };
}

export async function probeExtensionGrpc(ctx: ExtensionContext, path: string, messages: Uint8Array[], token?: string, marker?: string) {
  const client = connect(`https://${ctx.grpcTarget}`, { ca: ctx.ca });
  try {
    const body = Buffer.concat(messages.map(message => {
      const frame = Buffer.alloc(5);
      frame.writeUInt32BE(message.length, 1);
      return Buffer.concat([frame, message]);
    }));
    const response = await new Promise<IncomingHttpHeaders>((resolve, reject) => {
      client.once('error', reject);
      const request = client.request({
        ':method': 'POST', ':path': path,
        'content-type': 'application/grpc+proto', te: 'trailers',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(marker ? { 'x-request-id': marker } : {}),
      });
      const headers: IncomingHttpHeaders = {};
      request.on('response', values => { Object.assign(headers, values); });
      request.on('trailers', (values: IncomingHttpHeaders) => { Object.assign(headers, values); });
      request.on('error', reject);
      request.on('end', () => resolve(headers));
      request.setTimeout(8_000, () => request.destroy(new Error('gRPC probe timed out')));
      request.resume();
      request.end(body);
    });
    return response;
  } finally {
    client.close();
  }
}
