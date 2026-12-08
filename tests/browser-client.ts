import { client, projectId, CloudError, FailureCode, type OperationEvent } from '@spitzli/cloud-client';
import { connectBrowser } from '@spitzli/cloud-client/browser';

export async function provisionInBrowser(base: string, token: string, projectValue: string, key: string, image: string) {
  const project = projectId(projectValue);
  const first = await connectBrowser(token, base);
  const receipt = await client(first).apps.create({ project, name: 'browser', image }, { idempotencyKey: key });
  if (!receipt.app || !receipt.operation) throw new Error('incomplete receipt');
  let firstCursor = 0;
  try {
    await first.watch({ project, operation: receipt.operation }, event => {
      firstCursor = event.cursor;
      first.close();
    });
  } catch (error) {
    if (!firstCursor) throw error;
  }
  first.close();
  const second = await connectBrowser(token, base);
  try {
    const events: OperationEvent[] = [];
    await second.watch({ project, operation: receipt.operation, after: firstCursor }, event => events.push(event));
    const cloud = client(second);
    const final = await cloud.operations.wait(project, receipt.operation);
    const app = await cloud.apps.get(project, receipt.app);
    const page = await cloud.apps.list({ project, after: (BigInt(receipt.app.value) - 1n).toString(), pageSize: 1 });
    if (page.apps[0]?.id?.value !== receipt.app.value) throw new Error('Socket app list did not include the new app');
    const stale = await cloud.operations.events({ project, operation: receipt.operation, after: 500 })
      .catch((error: unknown) => error);
    if (!(stale instanceof CloudError) || stale.failure.code !== FailureCode.CURSOR_INVALID) {
      throw new Error('Socket replay accepted an invalid cursor');
    }
    return { receipt, app, state: final.state, firstCursor, cursors: events.map(event => event.cursor) };
  } finally {
    second.close();
  }
}

Object.assign(globalThis, { provisionInBrowser });

export async function inspectSocketGuards(base: string, token: string, project: string) {
  const response = await fetch(new URL('/v1/socket-ticket', base), {
    method: 'POST', headers: { authorization: `Bearer ${token}` },
  });
  const reply: unknown = await response.json();
  if (!reply || typeof reply !== 'object' || !('ticket' in reply) || typeof reply.ticket !== 'string') {
    throw new Error('Socket ticket missing');
  }
  const url = new URL('/v1/socket', base);
  url.protocol = 'wss:';
  const protocols = ['spitzli.cloud.v1', `ticket.${reply.ticket}`];
  const socket = new WebSocket(url, protocols);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('Socket upgrade refused')), { once: true });
  });
  function exchange(value: unknown): Promise<unknown> {
    return new Promise(resolve => {
      socket.addEventListener('message', (message: MessageEvent<unknown>) => {
        resolve(typeof message.data === 'string' ? JSON.parse(message.data) : undefined);
      }, { once: true });
      socket.send(JSON.stringify(value));
    });
  }
  const malformed = await exchange({ id: 'invalid', operation: 'apps.v1.create', input: { project: { value: 'bad' } } });
  const denied = await exchange({
    id: 'tenant', operation: 'apps.v1.get', input: {
      project: { value: project }, app: { value: '123456789012345679' },
    },
  });
  const overflow = new Promise<number>(resolve => socket.addEventListener('close', event => resolve(event.code), { once: true }));
  socket.send('x'.repeat(16_385));
  const code = await overflow;
  const reused = new WebSocket(url, protocols);
  const reopened = await new Promise<boolean>(resolve => {
    reused.addEventListener('open', () => resolve(true), { once: true });
    reused.addEventListener('close', () => resolve(false), { once: true });
  });
  if (reopened) reused.close();
  return { malformed, denied, code, reopened };
}
Object.assign(globalThis, { inspectSocketGuards });
