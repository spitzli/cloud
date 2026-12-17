import { create, fromJsonString, toJson, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import Ajv from 'ajv';
import { CloudError, type CallOptions, type ExtensionBinding, type ExtensionTransport, type Transport, type WatchInput, type OperationEvent } from './index.js';
import { schemas, watchOperation, websocketProtocol } from './gen/catalog.js';
import { FailureSchema, ListEventsRequestSchema, OperationEventSchema } from './gen/spitzli/cloud/v1/cloud_pb.js';

type ObjectValue = Record<string, unknown>;
function record(value: unknown): value is ObjectValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const ajv = new Ajv();
const validators = new Map(Object.entries(schemas).map(([name, schema]) => [name, ajv.compile<unknown>(schema)]));
const extensionValidators = new WeakMap<object, ReturnType<typeof ajv.compile<unknown>>>();

function validate(schema: string | object, value: unknown) {
  if (typeof schema === 'string') {
    if (!validators.get(schema)?.(value)) throw new TypeError(`Invalid ${schema} payload`);
    return;
  }
  let validator = extensionValidators.get(schema);
  if (!validator) {
    validator = ajv.compile<unknown>(schema);
    extensionValidators.set(schema, validator);
  }
  if (!validator(value)) throw new TypeError('Invalid extension payload');
}

function domainError(input: unknown): Error {
  validate('Failure', input);
  return new CloudError(fromJsonString(FailureSchema, JSON.stringify(input)));
}

export async function connectBrowser(accessToken: string, base = window.location.origin) {
  const url = new URL('/v1/socket-ticket', base);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new TypeError('Browser transports require HTTPS outside loopback');
  }
  const response = await fetch(url, {
    method: 'POST', headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`Socket ticket rejected (${response.status})`);
  const ticket: unknown = await response.json();
  if (!record(ticket) || typeof ticket.ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket.ticket)) {
    throw new TypeError('Invalid socket ticket');
  }
  url.pathname = '/v1/socket';
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url, [websocketProtocol, `ticket.${ticket.ticket}`]);

  type Pending = { receive: (value: ObjectValue) => void; fail: (error: Error) => void; };
  const pending = new Map<string, Pending>();
  let correlation = 0n;
  socket.addEventListener('message', (frame: MessageEvent<unknown>) => {
    try {
      if (typeof frame.data !== 'string' || frame.data.length > 65_536) throw new TypeError('Invalid socket frame');
      const value: unknown = JSON.parse(frame.data);
      if (!record(value) || typeof value.id !== 'string') throw new TypeError('Missing correlation ID');
      const request = pending.get(value.id);
      if (!request) return;
      if (value.type === 'error') request.fail(domainError(value.error));
      else request.receive(value);
    } catch {
      socket.close(1002, 'Invalid server message');
    }
  });
  socket.addEventListener('close', () => {
    for (const request of pending.values()) request.fail(new Error('WebSocket disconnected'));
    pending.clear();
  });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error('WebSocket connection timed out'));
    }, 8_000);
    socket.addEventListener('close', () => {
      clearTimeout(timeout);
      reject(new Error('WebSocket connection refused'));
    }, { once: true });
    socket.addEventListener('open', () => {
      clearTimeout(timeout);
      if (socket.protocol === websocketProtocol) resolve();
      else {
        socket.close();
        reject(new Error('Unexpected WebSocket subprotocol'));
      }
    }, { once: true });
  });

  function send(value: ObjectValue) {
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 32_768) {
      throw new Error('WebSocket is unavailable or backpressured');
    }
    socket.send(JSON.stringify(value));
  }

  async function call<I extends DescMessage, O extends DescMessage>(
    binding: Parameters<Transport['call']>[0] | ExtensionBinding, inputType: I, outputType: O, input: MessageShape<I>,
    options?: CallOptions & { idempotencyKey?: string },
  ): Promise<MessageShape<O>> {
    const payload = toJson(inputType, input);
    validate(binding.input, payload);
    options?.signal?.throwIfAborted();
    if (pending.size >= 16) throw new Error('Too many pending calls');
    const id = String(++correlation);
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        pending.delete(id);
        options?.signal?.removeEventListener('abort', abort);
      };
      const fail = (error: Error) => { done(); reject(error); };
      const abort = () => fail(new Error('WebSocket wait aborted'));
      const timer = setTimeout(() => fail(new Error('WebSocket response timed out')), 8_000);
      pending.set(id, {
        fail,
        receive(value) {
          try {
            if (value.type !== 'result') throw new Error('Unexpected reply type');
            validate(binding.output, value.result);
            const output = fromJsonString(outputType, JSON.stringify(value.result));
            done();
            resolve(output);
          } catch (error) {
            fail(error instanceof Error ? error : new Error('Invalid response'));
          }
        },
      });
      options?.signal?.addEventListener('abort', abort, { once: true });
      try {
        send({ id, operation: binding.socket, input: payload, idempotencyKey: options?.idempotencyKey });
      } catch (error) {
        fail(error instanceof Error ? error : new Error('Socket send failed'));
      }
    });
  }
  const transport: ExtensionTransport = { call, callExtension: call };

  let watching = false;
  function watch(input: WatchInput, onEvent: (event: OperationEvent) => void, signal?: AbortSignal) {
    const payload = toJson(ListEventsRequestSchema, create(ListEventsRequestSchema, input));
    validate('ListEventsRequest', payload);
    signal?.throwIfAborted();
    if (watching || pending.size >= 16) throw new Error('A subscription is already active or the socket is busy');
    watching = true;
    const id = String(++correlation);
    let cursor = input.after ?? 0;
    return new Promise<number>((resolve, reject) => {
      const done = () => {
        watching = false;
        pending.delete(id);
        signal?.removeEventListener('abort', abort);
        clearTimeout(timeout);
      };
      const fail = (error: Error) => { done(); reject(error); };
      const abort = () => {
        if (socket.readyState === WebSocket.OPEN) {
          try { send({ id: String(++correlation), operation: 'operations.v1.cancel', input: {} }); }
          catch { socket.close(); }
        }
        fail(new Error('Subscription aborted'));
      };
      const timeout = setTimeout(abort, 60_000);
      pending.set(id, {
        fail,
        receive(value) {
          if (value.type === 'result') return;
          if (value.type === 'complete') {
            done();
            resolve(cursor);
            return;
          }
          try {
            if (value.type !== 'event') throw new Error('Unexpected subscription reply');
            validate('OperationEvent', value.event);
            const event = fromJsonString(OperationEventSchema, JSON.stringify(value.event));
            if (event.cursor !== cursor + 1) throw new Error('Operation cursor gap');
            onEvent(event);
            cursor = event.cursor;
          } catch (error) {
            socket.close(1002, 'Invalid event');
            fail(error instanceof Error ? error : new Error('Invalid event'));
          }
        },
      });
      signal?.addEventListener('abort', abort, { once: true });
      try { send({ id, operation: watchOperation, input: payload }); }
      catch (error) { fail(error instanceof Error ? error : new Error('Socket send failed')); }
    });
  }

  return { ...transport, watch, close: () => socket.close() };
}
