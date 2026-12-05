import { expect, test } from 'bun:test';
import { fromJsonString } from '@bufbuild/protobuf';
import { CloudError, appId, client, operationId, projectId, type Transport } from '@spitzli/cloud-client';

const id = '9223372036854775807';
const project = projectId(id);
const operation = operationId(id);

test('SDK waits on the operation, surfaces terminal failures and honors cancellation', async () => {
  let calls = 0;
  let state = 'OPERATION_STATE_PENDING';
  const transport: Transport = {
    call(binding, _inputType, outputType) {
      expect(binding.method).toBe('Operations.GetOperation');
      calls++;
      return Promise.resolve(fromJsonString(outputType, JSON.stringify({
        state, failure: state === 'OPERATION_STATE_FAILED' ? { code: 'FAILURE_CODE_PROVIDER_FAILED' } : undefined,
      })));
    },
  };
  const cloud = client(transport);
  const abort = new AbortController();
  const waiting = cloud.operations.wait(project, operation, { signal: abort.signal });
  abort.abort();
  expect(await waiting.catch((error: unknown) => error)).toBeInstanceOf(Error);
  expect(calls).toBe(1);

  state = 'OPERATION_STATE_FAILED';
  expect(await cloud.operations.wait(project, operation).catch((error: unknown) => error)).toBeInstanceOf(CloudError);
  expect(calls).toBe(2);

  const checkPublicTypes = () => {
    // @ts-expect-error Resource ID roles are incompatible.
    void cloud.apps.get(appId(id), appId(id));
    // @ts-expect-error Image is required input.
    void cloud.apps.create({ project, name: 'test' }, { idempotencyKey: 'key' });
  };
  expect(typeof checkPublicTypes).toBe('function');
});

test('preserves 64-bit decimals and rejects malformed IDs', () => {
  expect(projectId(id).value).toBe(id);
  expect(() => appId('9223372036854775808')).toThrow(TypeError);
  expect(() => appId('01')).toThrow(TypeError);
  expect(() => projectId('not-an-id')).toThrow(TypeError);
  expect(() => appId('00000000-0000-0000-0000-000000000000')).toThrow(TypeError);
});
