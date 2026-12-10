import { create, fromBinary, toBinary, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import { credentials, Client, Metadata, type ServiceError } from '@grpc/grpc-js';
import { CloudError, type CallOptions, type ExtensionBinding, type ExtensionTransport, type Transport, type WatchInput, type OperationEvent } from './index.js';
import { grpcFailure } from './grpc-error.js';
import { ListEventsRequestSchema, OperationEventSchema } from './gen/spitzli/cloud/v1/cloud_pb.js';

function domainError(error: ServiceError): Error {
  const details = error.metadata.get('grpc-status-details-bin')[0];
  if (details instanceof Uint8Array) {
    const failure = grpcFailure(details, error.details);
    if (failure) return new CloudError(failure);
  }
  return error;
}

export function grpcTransport(settings: {
  target: string;
  accessToken: () => string | Promise<string>;
  insecureLoopback?: boolean;
  rootCertificate?: Buffer;
}) {
  if (settings.insecureLoopback && !/^(?:127\.0\.0\.1|\[::1\]):\d+$/.test(settings.target)) {
    throw new TypeError('Cleartext gRPC requires a loopback target');
  }
  const grpc = new Client(settings.target,
    settings.insecureLoopback ? credentials.createInsecure() : credentials.createSsl(settings.rootCertificate),
    { 'grpc.max_receive_message_length': 65536 },
  );
  async function call<I extends DescMessage, O extends DescMessage>(
    binding: Parameters<Transport['call']>[0] | ExtensionBinding, inputType: I, outputType: O, input: MessageShape<I>,
    options?: CallOptions & { idempotencyKey?: string },
  ): Promise<MessageShape<O>> {
    options?.signal?.throwIfAborted();
    const metadata = new Metadata();
    metadata.set('authorization', `Bearer ${await settings.accessToken()}`);
    if (options?.idempotencyKey) metadata.set('idempotency-key', options.idempotencyKey);
    options?.signal?.throwIfAborted();
    const rpc = 'rpc' in binding ? binding.rpc : coreRpc(binding.method);
    return new Promise((resolve, reject) => {
      const cancel = () => call.cancel();
      const call = grpc.makeUnaryRequest(
        rpc,
        message => Buffer.from(toBinary(inputType, message)), bytes => fromBinary(outputType, bytes),
        input, metadata, { deadline: Date.now() + 8_000 },
        (error, output) => {
          options?.signal?.removeEventListener('abort', cancel);
          if (options?.signal?.aborted) {
            reject(options.signal.reason instanceof Error ? options.signal.reason : new Error('Call aborted'));
          } else if (error) {
            reject(domainError(error));
          } else if (output) {
            resolve(output);
          } else {
            reject(new Error('Missing gRPC response'));
          }
        },
      );
      options?.signal?.addEventListener('abort', cancel, { once: true });
      if (options?.signal?.aborted) cancel();
    });
  }
  const transport: ExtensionTransport = { call, callExtension: call };
  async function watch(input: WatchInput, onEvent: (event: OperationEvent) => void, signal?: AbortSignal) {
    const metadata = new Metadata();
    metadata.set('authorization', `Bearer ${await settings.accessToken()}`);
    signal?.throwIfAborted();
    let cursor = input.after ?? 0;
    return new Promise<number>((resolve, reject) => {
      const stream = grpc.makeServerStreamRequest(
        '/spitzli.cloud.v1.Operations/WatchEvents',
        message => Buffer.from(toBinary(ListEventsRequestSchema, message)),
        bytes => fromBinary(OperationEventSchema, bytes),
        create(ListEventsRequestSchema, input), metadata, { deadline: Date.now() + 60_000 },
      );
      const cancel = () => stream.cancel();
      const done = () => signal?.removeEventListener('abort', cancel);
      stream.on('data', (event: OperationEvent) => {
        if (signal?.aborted) return;
        try {
          if (event.cursor !== cursor + 1) throw new Error('Operation cursor gap');
          onEvent(event);
          cursor = event.cursor;
        } catch (error) {
          cancel();
          reject(error instanceof Error ? error : new Error('Event handler failed'));
        }
      });
      stream.on('error', (error: ServiceError) => { done(); reject(domainError(error)); });
      stream.on('end', () => { done(); resolve(cursor); });
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
    });
  }
  return { ...transport, watch, close: () => grpc.close() };
}

function coreRpc(binding: string): string {
  const [service, method] = binding.split('.');
  return `/spitzli.cloud.v1.${service ?? ''}/${method ?? ''}`;
}
