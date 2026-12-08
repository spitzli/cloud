import { expect, test } from 'bun:test';
import { appId, CloudError, FailureCode, operationId, OperationState, projectId, ResourceState } from '@spitzli/cloud-client';
import { apiHeaders, asRecord, hasSandbox, image, mcp, project, remote, request, result, rpcMeta, setting, tool } from './client';

const testMode = () => setting('TEST_MODE');
const prefix = () => `/v1/projects/${project().value}`;
const createBody = (replicas?: number) => ({ name: 'from-api', image, replicas });
const headers = (key: string) => ({ ...apiHeaders(), 'idempotency-key': `${testMode()}-${key}` });

test.skipIf(!hasSandbox)('REST-origin receipt replays through gRPC and MCP, then updates and deletes', async () => {
  const { cloud, transport } = remote();
  try {
    const response = await request(`${prefix()}/apps`, { method: 'POST', headers: headers('rest'), body: JSON.stringify(createBody()) });
    expect(response.status).toBe(202);
    const location = response.headers.get('location');
    const originalId = location?.split('/').at(-1);
    if (!originalId) throw new Error('missing original operation location');
    // Keep the response body unread until the provider has committed.
    await cloud.operations.wait(project(), operationId(originalId));
    await response.body?.cancel();

    const replay = await cloud.apps.create({ project: project(), ...createBody(1) }, { idempotencyKey: `${testMode()}-rest` });
    if (!replay.app || !replay.operation) throw new Error('missing receipt');
    for (const id of [project().value, replay.app.value, replay.operation.value]) {
      expect(id).toMatch(/^[1-9][0-9]{0,18}$/);
      expect(BigInt(id)).toBeLessThanOrEqual(9223372036854775807n);
    }
    expect(response.headers.get('location')).toBe(`${prefix()}/operations/${replay.operation.value}`);
    const created = await cloud.operations.wait(project(), replay.operation);
    expect(created.state).toBe(OperationState.SUCCEEDED);
    expect(created.attempts).toBe(1);
    const catalog = await result(await mcp('tools/list', {}));
    expect(Array.isArray(catalog.tools) ? catalog.tools.length : undefined).toBe(7);
    const original = await tool('apps_v1_create', {
      project: { value: project().value }, ...createBody(1), idempotencyKey: `${testMode()}-rest`,
    });
    expect(asRecord(original.structuredContent)).toEqual({ app: { value: replay.app.value }, operation: { value: replay.operation.value } });
    const uri = `spitzli://projects/${project().value}/operations/${replay.operation.value}`;
    const resource = await result(await mcp('resources/read', { uri }));
    expect(Array.isArray(resource.contents) && resource.contents.length).toBe(1);

    const change = await request(`${prefix()}/apps/${replay.app.value}`, {
      method: 'PUT', headers: { ...headers('update'), 'if-match': '"1"' }, body: JSON.stringify({ image, replicas: 2 }),
    });
    expect(change.status).toBe(202);
    const updated = asRecord(await change.json());
    const updateId = asRecord(updated.operation).value;
    if (typeof updateId !== 'string') throw new Error('missing updated operation');
    await cloud.operations.wait(project(), operationId(updateId));
    const observed = await cloud.apps.get(project(), replay.app);
    expect(observed.generation).toBe(2);
    expect(observed.replicas).toBe(2);
    const stale = await request(`${prefix()}/apps/${replay.app.value}`, {
      method: 'DELETE', headers: { ...headers('stale'), 'if-match': '"1"' },
    });
    expect(stale.status).toBe(412);
    const invalidRest = await request(`${prefix()}/apps`, { method: 'POST', headers: headers('invalid'), body: JSON.stringify(createBody(11)) });
    expect(invalidRest.status).toBe(400);
    const deletion = await cloud.apps.delete({ project: project(), app: replay.app, expectedGeneration: 2 },
      { idempotencyKey: `${testMode()}-delete` });
    if (!deletion.operation) throw new Error('missing delete receipt');
    await cloud.operations.wait(project(), deletion.operation);
    expect((await cloud.apps.get(project(), replay.app)).state).toBe(ResourceState.DELETED);
  } finally {
    transport.close();
  }
}, 20_000);

test.skipIf(!hasSandbox)('gRPC and MCP independently initiate mutations and enforce live IAM and scopes', async () => {
  const { cloud, transport } = remote();
  const neighbor = remote(setting('TEST_OTHER_TOKEN'));
  const otherProject = projectId(setting('TEST_NEIGHBOR'));
  try {
    const created = await cloud.apps.create({ project: project(), ...createBody() }, { idempotencyKey: `${testMode()}-grpc-origin` });
    if (!created.app || !created.operation) throw new Error('missing receipt');
    expect((await cloud.operations.wait(project(), created.operation)).state).toBe(OperationState.SUCCEEDED);
    const args = { project: { value: project().value }, ...createBody(), idempotencyKey: `${testMode()}-mcp-origin` };
    const invalid = await tool('apps_v1_create', { ...args, replicas: '1' });
    expect(invalid.isError).toBe(true);
    expect(asRecord(asRecord(invalid.structuredContent).error).code).toBe('FAILURE_CODE_INVALID_INPUT');
    const accepted = await tool('apps_v1_create', args);
    const receipt = asRecord(accepted.structuredContent);
    const id = asRecord(receipt.operation).value;
    if (typeof id !== 'string') throw new Error('missing MCP operation');
    expect((await cloud.operations.wait(project(), operationId(id))).state).toBe(OperationState.SUCCEEDED);
    const denied = await tool('apps_v1_create', args, setting('TEST_LIMITED_TOKEN'));
    expect(denied.isError).toBe(true);
    const otherRead = await tool('operations_v1_get', {
      project: { value: project().value }, operation: { value: created.operation.value }
    }, setting('TEST_OTHER_MCP_TOKEN'));
    expect(otherRead.isError).toBe(true);
    const limitedTools = await result(await mcp('tools/list', {}, setting('TEST_LIMITED_TOKEN')));
    expect(Array.isArray(limitedTools.tools) ? limitedTools.tools.length : undefined).toBe(4);
    const listedApp = asRecord(receipt.app).value;
    if (typeof listedApp !== 'string') throw new Error('missing MCP app ID');
    const listInput = { project: project(), after: created.app.value, pageSize: 1 };
    const page = await cloud.apps.list(listInput);
    expect(page.apps.map(app => app.id?.value)).toEqual([listedApp]);
    const restList = await request(`${prefix()}/apps?after=${created.app.value}&pageSize=1`, { headers: apiHeaders() });
    expect(restList.status).toBe(200);
    const restApps = asRecord(await restList.json()).apps;
    expect(asRecord(asRecord(Array.isArray(restApps) ? restApps[0] : {}).id).value).toBe(listedApp);
    const toolPage = await tool('apps_v1_list', { project: { value: project().value }, after: created.app.value, pageSize: 1 });
    const toolApps = asRecord(toolPage.structuredContent).apps;
    expect(asRecord(asRecord(Array.isArray(toolApps) ? toolApps[0] : {}).id).value).toBe(listedApp);
    const empty = await request(`${prefix()}/apps?after=9223372036854775807`, { headers: apiHeaders() });
    expect(asRecord(await empty.json()).apps).toEqual([]);
    for (const invalid of ['after=not-an-id', 'pageSize=21', 'pageSize=0']) {
      expect((await request(`${prefix()}/apps?${invalid}`, { headers: apiHeaders() })).status).toBe(400);
    }
    expect((await request(`${prefix()}/apps?after=${created.app.value}`, { headers: apiHeaders(setting('TEST_OTHER_TOKEN')) })).status).toBe(403);
    expect(await neighbor.cloud.apps.get(project(), created.app).catch((error: unknown) => error)).toBeInstanceOf(CloudError);
    const foreign = await request(`${prefix()}/apps/${created.app.value}`, { headers: apiHeaders(setting('TEST_OTHER_TOKEN')) });
    expect(foreign.status).toBe(403);
    expect(await neighbor.cloud.apps.get(otherProject, appId(created.app.value)).catch((error: unknown) => error)).toBeInstanceOf(CloudError);

    try {
      await cloud.apps.create({ project: project(), ...createBody(0) }, { idempotencyKey: `${testMode()}-bad-replicas` });
      throw new Error('expected validation error');
    } catch (error) {
      expect(error instanceof CloudError && error.failure.code).toBe(FailureCode.INVALID_INPUT);
    }
    const conflict = await request(`${prefix()}/apps`, { method: 'POST', headers: headers('grpc-origin'), body: JSON.stringify(createBody(3)) });
    expect(conflict.status).toBe(409);
    const expired = await request(`${prefix()}/apps/${created.app.value}`, { headers: apiHeaders(setting('TEST_EXPIRED_TOKEN')) });
    expect(expired.status).toBe(401);
    expect((await mcp('tools/list', {}, setting('TEST_TOKEN'))).status).toBe(401);

    const assets = await request('/.well-known/oauth-protected-resource/mcp');
    expect(asRecord(await assets.json()).resource).toBe(`${setting('TEST_ORIGIN')}/mcp`);
    const unsupported = await mcp('tools/list', {}, undefined, '2025-11-25');
    const unsupportedBody = asRecord(await unsupported.json());
    expect(unsupportedBody.error).toBeDefined();
    const discovery = await result(await mcp('server/discover', {}));
    expect(discovery.supportedVersions).toEqual(['2026-07-28']);
  } finally {
    transport.close();
    neighbor.transport.close();
  }
}, 20_000);

test.skipIf(!hasSandbox)('local MCP stdio uses protocol-only stdout', async () => {
  const subprocess = Bun.spawn(['target/debug/server', 'mcp-stdio'], {
    env: { ...process.env, CLOUD_MCP_TOKEN: setting('TEST_MCP_TOKEN') },
    stdout: 'pipe', stdin: 'pipe', stderr: 'inherit',
  });
  try {
    await subprocess.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: rpcMeta },
    }) + '\n');
    await subprocess.stdin.flush();
    const reader = subprocess.stdout.getReader();
    const answer = await reader.read();
    reader.releaseLock();
    const response = asRecord(JSON.parse(new TextDecoder().decode(answer.value)));
    expect(asRecord(response.result).tools).toHaveLength(7);
  } finally {
    await subprocess.stdin.end();
    subprocess.kill();
    await subprocess.exited;
  }
}, 10_000);
