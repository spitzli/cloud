import { create, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import { methods } from './gen/catalog.js';
import {
  AppBuildSchema, AppPageSchema, AppSchema, AppIdSchema, BuildIdSchema, CreateAppRequestSchema, DeleteAppRequestSchema, EventPageSchema,
  GetAppBuildRequestSchema, GetAppRequestSchema, GetOperationRequestSchema, ListAppsRequestSchema, ListEventsRequestSchema, OperationIdSchema,
  OperationReceiptSchema, OperationSchema, OperationState, ProjectIdSchema, QueueAppBuildRequestSchema, UpdateAppRequestSchema,
} from './gen/spitzli/cloud/v1/cloud_pb.js';
import type { AppId, BuildId, Failure, OperationId, ProjectId } from './gen/spitzli/cloud/v1/cloud_pb.js';

export type { App, AppBuild, AppId, AppPage, BuildId, EventPage, Failure, Operation, OperationEvent, OperationId, OperationReceipt, ProjectId } from './gen/spitzli/cloud/v1/cloud_pb.js';
export { BuildState, FailureCode, OperationState, ResourceState } from './gen/spitzli/cloud/v1/cloud_pb.js';
export { Code, ConnectError, connectClient, type ConnectClientOptions } from './connect.js';
export * as iamProto from './gen/spitzli/iam/v1/iam_pb.js';

export type { PageOptions } from './pagination.js';
export { StorageError, storageClient, type FileArea, type FileAreaInfo, type FileAreaPage, type FilePage, type StoredFile } from './storage.js';
export { IamError, iamClient, type CustomIamRole, type IamBinding, type IamEffect, type IamGroup, type IamGroups, type IamOptions, type IamPolicy, type IamProjects, type IamResource, type InheritedIamPolicy, type ProjectIamTags, type PermissionDecision } from './iam.js';

export class CloudError extends Error {
  constructor(public readonly failure: Failure) {
    super(`Cloud error ${failure.code}${failure.field ? ` (${failure.field})` : ''}`);
  }
}

function checkedId(value: string): string {
  if (/^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n) {
    return value;
  }
  throw new TypeError('Expected a positive signed 64-bit decimal ID');
}

export const projectId = (value: string): ProjectId => create(ProjectIdSchema, { value: checkedId(value) });
export const appId = (value: string): AppId => create(AppIdSchema, { value: checkedId(value) });
export const buildId = (value: string): BuildId => create(BuildIdSchema, { value: checkedId(value) });
export const operationId = (value: string): OperationId => create(OperationIdSchema, { value: checkedId(value) });

export type CallOptions = { signal?: AbortSignal; };
export type MutationOptions = CallOptions & { idempotencyKey: string; };
export type WatchInput = { project: ProjectId; operation: OperationId; after?: number; };

export type ExtensionBinding = {
  rpc: `/${string}/${string}`;
  socket: string;
  input: object;
  output: object;
};

export interface Transport {
  call<I extends DescMessage, O extends DescMessage>(
    binding: typeof methods[keyof typeof methods],
    inputType: I, outputType: O, input: MessageShape<I>,
    options?: CallOptions & { idempotencyKey?: string },
  ): Promise<MessageShape<O>>;
}

export interface ExtensionTransport extends Transport {
  callExtension<I extends DescMessage, O extends DescMessage>(
    binding: ExtensionBinding, inputType: I, outputType: O, input: MessageShape<I>, options?: CallOptions,
  ): Promise<MessageShape<O>>;
}

export function client(transport: Transport) {
  const operation = (project: ProjectId, id: OperationId, options?: CallOptions) =>
    transport.call(methods.GetOperation, GetOperationRequestSchema, OperationSchema,
      create(GetOperationRequestSchema, { project, operation: id }), options);

  return {
    apps: {
      create: (input: { project: ProjectId; name: string; image: string; replicas?: number }, options: MutationOptions) =>
        transport.call(methods.CreateApp, CreateAppRequestSchema, OperationReceiptSchema, create(CreateAppRequestSchema, input), options),
      get: (project: ProjectId, app: AppId, options?: CallOptions) =>
        transport.call(methods.GetApp, GetAppRequestSchema, AppSchema, create(GetAppRequestSchema, { project, app }), options),
      list: (input: { project: ProjectId; after?: string; pageSize?: number }, options?: CallOptions) =>
        transport.call(methods.ListApps, ListAppsRequestSchema, AppPageSchema, create(ListAppsRequestSchema, input), options),
      update: (input: { project: ProjectId; app: AppId; expectedGeneration: number; image: string; replicas: number }, options: MutationOptions) =>
        transport.call(methods.UpdateApp, UpdateAppRequestSchema, OperationReceiptSchema, create(UpdateAppRequestSchema, input), options),
      delete: (input: { project: ProjectId; app: AppId; expectedGeneration: number }, options: MutationOptions) =>
        transport.call(methods.DeleteApp, DeleteAppRequestSchema, OperationReceiptSchema, create(DeleteAppRequestSchema, input), options),
    },
    builds: {
      queue: (input: { project: ProjectId; app: AppId; expectedGeneration: number; commit: string }, options: MutationOptions) =>
        transport.call(methods.QueueAppBuild, QueueAppBuildRequestSchema, AppBuildSchema, create(QueueAppBuildRequestSchema, input), options),
      get: (project: ProjectId, app: AppId, build: BuildId, options?: CallOptions) =>
        transport.call(methods.GetAppBuild, GetAppBuildRequestSchema, AppBuildSchema, create(GetAppBuildRequestSchema, { project, app, build }), options),
    },
    operations: {
      get: operation,
      events: (input: WatchInput, options?: CallOptions) =>
        transport.call(methods.ListEvents, ListEventsRequestSchema, EventPageSchema, create(ListEventsRequestSchema, input), options),
      wait: async (project: ProjectId, id: OperationId, options?: CallOptions) => {
        const deadline = AbortSignal.timeout(45_000);
        const signal = options?.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
        while (true) {
          signal.throwIfAborted();
          const result = await operation(project, id, { signal });
          if (result.state === OperationState.SUCCEEDED) return result;
          if (result.state === OperationState.FAILED || result.state === OperationState.OUTCOME_UNKNOWN) {
            if (result.failure) throw new CloudError(result.failure);
            throw new Error('Missing terminal failure details');
          }
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer);
              reject(signal.reason instanceof Error ? signal.reason : new Error('Wait aborted'));
            };
            const timer = setTimeout(() => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            }, 200);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();
          });
        }
      },
    },
  };
}
