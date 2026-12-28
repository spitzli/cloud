import { create, toBinary } from '@bufbuild/protobuf';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { AnySchema, anyPack } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, connectClient } from '@spitzli/cloud';
import { FailureCode, FailureSchema } from '@spitzli/cloud/proto';
import { expect, test } from 'bun:test';
import { grpcFailure } from '../packages/client/src/grpc-error';

test('Connect SDK uses the public service path, typed IDs and mutation metadata', async () => {
  const project = { value: '9223372036854775807' };
  const app = { value: '9223372036854775806' };
  const operation = { value: '9223372036854775805' };
  const cloud = connectClient('https://console.example/rpc', {
    fetch: async (input, init) => {
      expect(input).toBe('https://console.example/rpc/spitzli.cloud.v1.Apps/CreateApp');
      expect(init?.method).toBe('POST');
      const headers = new Headers(init?.headers);
      expect(headers.get('content-type')).toBe('application/json');
      expect(headers.get('connect-protocol-version')).toBe('1');
      expect(headers.get('idempotency-key')).toBe('connect-unit-create');
      expect(JSON.parse(await new Response(init?.body).text()) as object).toEqual({ project, name: 'browser-app' });
      return Response.json({ app, operation });
    },
  });
  const receipt = await cloud.apps.createApp({ project, name: 'browser-app' }, {
    headers: { 'idempotency-key': 'connect-unit-create' },
  });
  expect(receipt.app?.value).toBe(app.value);
  expect(receipt.operation?.value).toBe(operation.value);
});

test('Connect SDK exposes the typed Failure in a denied response', async () => {
  const bytes = toBinary(FailureSchema, create(FailureSchema, { code: FailureCode.FORBIDDEN }));
  const cloud = connectClient('https://console.example', {
    fetch: () => Promise.resolve(Response.json({
      code: 'permission_denied',
      message: 'FAILURE_CODE_FORBIDDEN',
      details: [{ type: FailureSchema.typeName, value: Buffer.from(bytes).toString('base64') }],
    }, { status: 403 })),
  });
  const error = await cloud.apps.getApp({ project: { value: '1' }, app: { value: '2' } })
    .catch((cause: unknown) => cause);
  if (!(error instanceof ConnectError)) throw new Error('Expected a ConnectError');
  expect(error.code).toBe(Code.PermissionDenied);
  expect(error.findDetails(FailureSchema).map(detail => detail.code)).toEqual([FailureCode.FORBIDDEN]);
});

test('native SDK reads standard gRPC Failure details and older raw details', () => {
  const failure = create(FailureSchema, { code: FailureCode.INVALID_INPUT, field: 'replicas' });
  const description = 'FAILURE_CODE_INVALID_INPUT';
  const status = new BinaryWriter()
    .tag(1, WireType.Varint).int32(Code.InvalidArgument)
    .tag(2, WireType.LengthDelimited).string(description)
    .tag(3, WireType.LengthDelimited).bytes(toBinary(AnySchema, anyPack(FailureSchema, failure)))
    .finish();
  expect(grpcFailure(status)).toEqual(failure);
  expect(grpcFailure(toBinary(FailureSchema, failure), description)).toEqual(failure);
  expect(grpcFailure(toBinary(FailureSchema, failure))).toBeUndefined();
  expect(grpcFailure(toBinary(FailureSchema, failure), 'an unrelated gRPC error')).toBeUndefined();
  expect(grpcFailure(Uint8Array.of(0xff), description)).toBeUndefined();
});

test('IAM Connect carries optional page sizes and resumes with the exact returned cursor', async () => {
  const cursor = '9223372036854775806';
  const bodies: unknown[] = [];
  const { iam } = connectClient('https://console.example', {
    fetch: async (_input, init) => {
      bodies.push(await new Response(init?.body).json());
      return Response.json(bodies.length === 1 ? { nextCursor: cursor } : {});
    },
  });
  const first = await iam.listIamProjects({ pageSize: 1 });
  expect(first.nextCursor).toBe(cursor);
  const last = await iam.listIamProjects({ after: first.nextCursor });
  expect(last.nextCursor).toBeUndefined();
  await iam.listGroups({ organization: '7', pageSize: 3 });
  await iam.listServiceAccountApps({ project: '9', pageSize: 50 });
  expect(bodies).toEqual([
    { pageSize: 1 }, { after: cursor },
    { organization: '7', pageSize: 3 }, { project: '9', pageSize: 50 },
  ]);
});
