import { strict as assert } from 'node:assert';
import { CloudError, FailureCode, OperationState, ResourceState } from '@spitzli/cloud-client';
import { provision } from '../packages/client/examples/create';
import { image, project, remote } from './client';

const { cloud, transport } = remote();
try {
  assert.equal((await provision(transport, project(), 'node-grpc')).state, ResourceState.READY);
  await assert.rejects(cloud.apps.create({ project: project(), name: 'node', image, replicas: 0 },
    { idempotencyKey: 'bad' }), (error: unknown) => error instanceof CloudError && error.failure.code === FailureCode.INVALID_INPUT);
  await assert.rejects(cloud.apps.create({ project: project(), name: 'changed', image },
    { idempotencyKey: 'node-grpc' }), (error: unknown) => error instanceof CloudError && error.failure.code === FailureCode.IDEMPOTENCY_CONFLICT);
  const accepted = await cloud.apps.create({ project: project(), name: 'stream', image }, { idempotencyKey: 'node-stream' });
  assert(accepted.operation);
  const input = { project: project(), operation: accepted.operation };
  const cancel = new AbortController();
  await assert.rejects(transport.watch(input, event => {
    assert.equal(event.cursor, 1);
    cancel.abort();
  }, cancel.signal), /CANCELLED/);
  const states: OperationState[] = [];
  const cursor = await transport.watch({ ...input, after: 1 }, event => {
    if (event.operation) states.push(event.operation.state);
  });
  assert(cursor >= 3);
  assert.equal(states.at(-1), OperationState.SUCCEEDED);
  console.log('Node gRPC TLS mutation, wait, typed errors, stream cancellation and cursor replay passed');
} finally {
  transport.close();
}
