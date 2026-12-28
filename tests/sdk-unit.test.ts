import { expect, test } from 'bun:test';
import { fromJsonString } from '@bufbuild/protobuf';
import { iamClient, storageClient, CloudError, appId, client, operationId, projectId, type Transport } from '@spitzli/cloud';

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

test('IAM and storage accept legacy cursors and bounded pages without losing IDs or signals', async () => {
  const requests: string[] = [];
  const { signal } = new AbortController();
  const options = {
    accessToken: () => 'test',
    fetch: (url: URL, init: RequestInit) => {
      expect(init.signal).toBe(signal);
      requests.push(url.search);
      return Promise.resolve(Response.json({ items: [] }));
    },
  };
  const iam = iamClient('https://api.example', options);
  const files = storageClient('https://api.example', options);
  const file = 'f'.repeat(32);
  await iam.listGroups(id, id, signal);
  await iam.listPolicyProjects({ after: id, pageSize: 1 }, signal);
  await files.listAreas(id, { pageSize: 50 }, signal);
  await files.list({ workspace: id, area: id }, { after: file, pageSize: 3 }, signal);
  await files.listAreas(id, undefined, signal);
  expect(requests).toEqual([`?after=${id}`, `?after=${id}&pageSize=1`, '?pageSize=50', `?after=${file}&pageSize=3`, '']);
  for (const pageSize of [0, 51, 1.5, NaN]) {
    expect(() => iam.listPolicyProjects({ pageSize })).toThrow(RangeError);
  }
  expect(requests).toHaveLength(5);
});
