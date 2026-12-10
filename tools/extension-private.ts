import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { asRecord, rpcMeta } from '../tests/client';
import type { ExtensionContext } from './extension-evidence';
import { openExtensionSocket, probeExtensionGrpc, socketEvent } from './extension-wire';

export async function privateExtensionEvidence(ctx: ExtensionContext) {
  const token = randomBytes(32).toString('hex');
  const manifest = resolve(ctx.dir, 'private-manifest.yml');
  const config = resolve(ctx.dir, 'private-extension.yml');
  const original = await Bun.file('examples/m5-project-status/manifest.yml').text();
  writeFileSync(manifest, `${original}private: true\n`);
  writeFileSync(resolve(ctx.dir, 'extension.token'), token, { mode: 0o600 });
  writeFileSync(config, JSON.stringify({ extension: { manifest,
    descriptors: resolve('target/m5-project-status.bin'), provider_endpoint: `http://127.0.0.1:${ctx.providerPort}`,
    provider_token_file: 'extension.token',
  } }));
  const admin = (...args: string[]) => ctx.run([ctx.server, '--config', config, 'extension', ...args], {
    ...ctx.base, CLOUD_ADMIN_DSN: ctx.adminDsn,
  });
  const provider = Bun.spawn([resolve('target/debug/m5-project-status-provider')], {
    env: { ...ctx.env, PROVIDER_LISTEN: `127.0.0.1:${ctx.providerPort}`, PROVIDER_TOKEN: token },
    stdout: 'ignore', stderr: 'pipe',
  });
  ctx.services.add(provider);
  const providerLogs = new Response(provider.stderr).text();
  const core = Bun.spawn([ctx.server, '--config', config], {
    env: { ...ctx.env, ...ctx.base }, stdout: 'ignore', stderr: 'pipe',
  });
  ctx.services.add(core);
  const coreLogs = new Response(core.stderr).text();
  const restRoot = `${ctx.origin}/v1/projects/${ctx.project}/extensions/example.projectstatus.v1`;
  const rpcRoot = '/example.projectstatus.v1.ProjectStatus';
  const wsName = 'example.projectstatus.v1.status';
  const toolName = 'example_projectstatus_v1_status';
  const projectTools = async (project: string, token: string) => {
    const response = await fetch(`${ctx.origin}/v1/projects/${project}/extensions`, {
      tls: { ca: ctx.ca }, headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    return await response.text();
  };
  const unlisted = async () => {
    const empty = await projectTools(ctx.project, ctx.token);
    assert.equal(empty, '{"items":[]}');
    assert.equal(empty, await projectTools('9223372036854775807', ctx.token));
    assert.equal(empty, await projectTools(ctx.project, ctx.otherToken));
  };
  const rest = (suffix: string, token?: string) => fetch(restRoot + suffix, {
    tls: { ca: ctx.ca }, headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  async function mcp(name: string, token?: string, method = 'tools/call') {
    const response = await fetch(`${ctx.origin}/mcp`, { method: 'POST', tls: { ca: ctx.ca }, headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28', 'mcp-method': method,
      ...(method === 'tools/call' ? { 'mcp-name': name } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {
      ...(method === 'tools/call' ? { name, arguments: { project: { value: ctx.project } } } : {}), _meta: rpcMeta,
    } }) });
    return { status: response.status, body: await response.text() };
  }
  async function wsCall(socket: WebSocket, operation: string) {
    const pending = socketEvent(socket, 'message');
    socket.send(JSON.stringify({ id: 'private-probe', operation, input: { project: { value: ctx.project } } }));
    const reply = (await pending).data as unknown;
    assert(typeof reply === 'string');
    return asRecord(JSON.parse(reply));
  }
  async function compareUnknown(socket?: WebSocket, apiToken?: string, mcpToken?: string) {
    const query = '?invalid=input';
    const restReply = async (suffix: string) => {
      const response = await rest(suffix + query, apiToken);
      return { status: response.status, body: await response.text(), requestId: response.headers.get('x-request-id'),
        contentType: response.headers.get('content-type'), cache: response.headers.get('cache-control') };
    };
    const knownRest = await restReply('/status');
    assert.equal(knownRest.status, 404);
    assert.deepEqual(knownRest, await restReply('/unknown'));
    const grpcReply = async (method: string) => {
      const reply = await probeExtensionGrpc(ctx, rpcRoot + method, [Buffer.from([10, 255])], apiToken);
      return { status: reply['grpc-status'], message: reply['grpc-message'], details: reply['grpc-status-details-bin'],
        requestId: reply['x-request-id'], contentType: reply['content-type'] };
    };
    const knownGrpc = await grpcReply('/GetStatus');
    assert.equal(knownGrpc.status, '12');
    assert.deepEqual(knownGrpc, await grpcReply('/Unknown'));
    const rpcHttp = async (method: string, verb: string) => {
      const response = await fetch(ctx.origin + rpcRoot + method, {
        method: verb, tls: { ca: ctx.ca },
        headers: {
          ...(apiToken ? { authorization: `Bearer ${apiToken}` } : {}),
          ...(verb === 'POST' ? { 'content-type': 'application/json', 'connect-protocol-version': '1' } : {}),
        },
        ...(verb === 'POST' ? { body: `{"project":{"value":"${ctx.project}"}}` } : {}),
      });
      return { status: response.status, body: await response.text(), requestId: response.headers.get('x-request-id'),
        allow: response.headers.get('allow') };
    };
    for (const verb of ['POST', 'GET', 'OPTIONS']) {
      assert.deepEqual(await rpcHttp('/GetStatus', verb), await rpcHttp('/Unknown', verb));
    }
    assert.deepEqual(await mcp(toolName, mcpToken), await mcp('example_projectstatus_v1_unknown', mcpToken));
    if (socket) {
      const concealed = await wsCall(socket, wsName);
      assert.equal(asRecord(concealed.error).code, 'FAILURE_CODE_NOT_FOUND');
      assert.deepEqual(concealed, await wsCall(socket, 'example.projectstatus.v1.unknown'));
    }
  }

  await ctx.ready();
  admin('install');
  admin('enable-provider');
  await compareUnknown();
  const { socket } = await openExtensionSocket(ctx);
  try {
    await compareUnknown(socket, ctx.token, ctx.extensionMcpToken);
    await unlisted();
    admin('grant', ctx.project, 'developer-a');
    assert.match(await projectTools(ctx.project, ctx.token), /"namespace":"example\.projectstatus\.v1","title":"Project status"/);
    assert.equal(await projectTools(ctx.neighbor, ctx.token), '{"items":[]}');
    const discover = await mcp('', ctx.extensionMcpToken, 'tools/list');
    assert(discover.body.includes(toolName));
    const ws = await wsCall(socket, wsName);
    assert.equal(asRecord(ws.result).status, 'ready');
    const received = await rest('/status', ctx.token);
    assert.equal(received.status, 200);
    assert.deepEqual(asRecord(await received.json()), { status: 'ready' });
    const connected = await fetch(ctx.origin + rpcRoot + '/GetStatus', {
      method: 'POST', tls: { ca: ctx.ca }, headers: { authorization: `Bearer ${ctx.token}`,
        'content-type': 'application/json', 'connect-protocol-version': '1' },
      body: JSON.stringify({ project: { value: ctx.project } }),
    });
    assert.equal(connected.status, 200);
    assert.deepEqual(await connected.json(), { status: 'ready' });
    admin('disable-provider');
    assert.equal((await rest('/status', ctx.token)).status, 503);
    await unlisted();
    assert(!(await mcp('', ctx.extensionMcpToken, 'tools/list')).body.includes(toolName));
    admin('revoke', ctx.project, 'developer-a');
    await compareUnknown(socket, ctx.token, ctx.extensionMcpToken);
    await unlisted();
  } finally {
    socket.close();
    core.kill('SIGTERM');
    provider.kill('SIGTERM');
    await Promise.all([core.exited, provider.exited]);
    ctx.services.delete(core);
    ctx.services.delete(provider);
  }
  const calls = (await providerLogs).split('\n').filter(line => line.includes('project status request received'));
  assert.equal(calls.length, 3);
  assert(!(await coreLogs).includes(token));
  console.log('sandbox: private extension route responses match unknown routes across all four transports');
}
