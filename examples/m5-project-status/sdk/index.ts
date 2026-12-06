import { create } from '@bufbuild/protobuf';
import type { CallOptions, ExtensionTransport, ProjectId } from '@spitzli/cloud-client';
import {
  GetStatusRequestSchema, GetStatusResponseSchema,
} from './gen/example/projectstatus/v1/project_status_pb.js';
import type { GetStatusResponse } from './gen/example/projectstatus/v1/project_status_pb.js';
import { binding } from './binding.js';

export type { GetStatusResponse };

export function projectStatus(transport: ExtensionTransport) {
  return {
    get(project: ProjectId, options?: CallOptions): Promise<GetStatusResponse> {
      return transport.callExtension(binding, GetStatusRequestSchema, GetStatusResponseSchema,
        create(GetStatusRequestSchema, { project }), options);
    },
  };
}
