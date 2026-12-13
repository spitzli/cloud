import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { create, toBinary } from '@bufbuild/protobuf';
import { FailureCode, GetAppRequestSchema } from '../packages/client/src/gen/spitzli/cloud/v1/cloud_pb';
import { grpcFailure } from '../packages/client/src/grpc-error';
import { asRecord, rpcMeta } from '../tests/client';
import { openExtensionSocket, probeExtensionGrpc, socketEvent } from './extension-wire';

const GrpcCode = { OK: 0, INVALID_ARGUMENT: 3, NOT_FOUND: 5, PERMISSION_DENIED: 7, UNIMPLEMENTED: 12, UNAVAILABLE: 14, UNAUTHENTICATED: 16 } as const;
type GrpcCode = typeof GrpcCode[keyof typeof GrpcCode];
const mcpTool = 'example_projectstatus_v1_status';
const socketOperation = 'example.projectstatus.v1.status';

export type ExtensionContext = {
  dir: string;
  server: string;
  base: Record<string, string> & { CLOUD_DSN: string };
  env: NodeJS.ProcessEnv;
  services: Set<ReturnType<typeof Bun.spawn>>;
  ready: () => Promise<void>;
  run: (command: string[], env?: Record<string, string>) => string;
  adminDsn: string;
  origin: string;
  project: string;
  neighbor: string;
  ca: string;
  caPath: string;
  grpcTarget: string;
  providerPort: number;
  token: string;
  otherToken: string;
  mcpToken: string;
  extensionMcpToken: string;
  otherExtensionMcpToken: string;
};

export async function extensionEvidence(ctx: ExtensionContext) {
  const providerToken = randomBytes(32).toString('hex');
  const marker = `redact-extension-${randomBytes(8).toString('hex')}`;
  const secrets = [ctx.token, ctx.otherToken, ctx.mcpToken, ctx.extensionMcpToken, ctx.otherExtensionMcpToken, providerToken, marker];
  const config = resolve(ctx.dir, 'extension.yml');
  const manifest = resolve('examples/m5-project-status/manifest.yml');
  const configuration = {
    manifest,
    descriptors: resolve('target/m5-project-status.bin'),
    provider_endpoint: `http://127.0.0.1:${ctx.providerPort}`,
    provider_token_file: 'extension.token',
    database_jobs: true,
  };
  writeFileSync(resolve(ctx.dir, 'extension.token'), providerToken, { mode: 0o600 });
  const pluginDatabase = new URL(ctx.adminDsn);
  pluginDatabase.pathname = '/extension_plugin_schemas';
  writeFileSync(resolve(ctx.dir, 'plugin-admin.dsn'), pluginDatabase.toString(), { mode: 0o600 });
  const plugin_database = {
    admin_dsn_file: 'plugin-admin.dsn',
    credentials_directory: 'plugin-credentials',
    installations: { 'example.background.v1': { jobs: false } },
  };
  writeFileSync(config, JSON.stringify({ extension: configuration, plugin_database }), { mode: 0o600 });
  const admin = (...args: string[]) => ctx.run([ctx.server, '--config', config, 'extension', ...args], {
    ...ctx.base, CLOUD_ADMIN_DSN: ctx.adminDsn,
  });
  function capture(command: string[], env: Record<string, string>) {
    const child = Bun.spawn(command, { env: { ...ctx.env, ...env }, stdout: 'ignore', stderr: 'pipe' });
    ctx.services.add(child);
    const logs = new Response(child.stderr).text();
    return async () => {
      child.kill('SIGTERM');
      await child.exited;
      ctx.services.delete(child);
      return logs;
    };
  }
  const binary = ctx.run(['sha256sum', ctx.server]);
  const providerLogs = capture([resolve('target/debug/m5-project-status-provider')], {
    PROVIDER_LISTEN: `127.0.0.1:${ctx.providerPort}`, PROVIDER_TOKEN: providerToken,
  });
  const coreLogs = capture([ctx.server, '--config', config], ctx.base);
  const ids = new Map<string, { outcome: string; transport: string }>();
  function record(id: unknown, transport: string, outcome = 'ok') {
    assert(typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && !ids.has(id));
    ids.set(id, { outcome, transport });
    return id;
  }
  async function check(status: number, failure?: string, project = ctx.project, token = ctx.token, query = '') {
    const response = await fetch(`${ctx.origin}/v1/projects/${project}/extensions/example.projectstatus.v1/status${query}`, {
      tls: { ca: ctx.ca }, headers: { authorization: `Bearer ${token}`, 'x-request-id': marker },
    });
    const body = await response.text();
    assert.equal(response.status, status, `extension returned ${response.status} instead of ${status}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const requestId = record(response.headers.get('x-request-id'), 'rest', failure);
    for (const secret of secrets) assert(!body.includes(secret));
    const parsed = asRecord(JSON.parse(body));
    if (failure) assert.equal(asRecord(parsed.failure).code, failure);
    else assert.deepEqual(parsed, { status: 'ready' });
    return requestId;
  }
  async function checkGrpc(code: GrpcCode, failure?: string, project = ctx.project, token = ctx.token) {
    const child = Bun.spawn([resolve('target/debug/m5-project-status-client'), project], {
      env: { ...ctx.env, TEST_CA: ctx.caPath, TEST_GRPC_TLS: ctx.grpcTarget, TEST_TOKEN: token, TEST_REQUEST_MARKER: marker },
      stdout: 'pipe', stderr: 'inherit',
    });
    ctx.services.add(child);
    const [exit, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    ctx.services.delete(child);
    assert.equal(exit, 0, 'generated gRPC client could not connect');
    for (const secret of secrets) assert(!stdout.includes(secret));
    const reply = asRecord(JSON.parse(stdout));
    assert.equal(reply.code, code);
    if (failure) assert.equal(asRecord(reply.failure).code, failure);
    else assert.equal(reply.status, 'ready');
    return record(reply.requestId, 'grpc', failure);
  }

  async function checkRawGrpc(path: string, messages: Uint8Array[], code: GrpcCode) {
    const response = await probeExtensionGrpc(ctx, path, messages, ctx.token, marker);
    assert.equal(response['grpc-status'], String(code));
    for (const secret of secrets) assert(!JSON.stringify(response).includes(secret));
    if (code === GrpcCode.INVALID_ARGUMENT) {
      const details = response['grpc-status-details-bin'];
      assert(typeof details === 'string');
      assert.equal(grpcFailure(Buffer.from(details, 'base64'))?.code, FailureCode.INVALID_INPUT);
      record(response['x-request-id'], 'grpc', 'FAILURE_CODE_INVALID_INPUT');
    }
  }

  let commandId = 0;
  async function checkSocket(socket: WebSocket, failure?: string, project = ctx.project, invalidInput = false) {
    const id = `extension-${++commandId}`;
    const response = socketEvent(socket, 'message');
    socket.send(JSON.stringify({ id, operation: socketOperation,
      input: { project: { value: project }, ...(invalidInput ? { payload: marker } : {}) } }));
    const frame = (await response).data as unknown;
    assert(typeof frame === 'string');
    for (const secret of secrets) assert(!frame.includes(secret));
    const payload = asRecord(JSON.parse(frame));
    assert.equal(payload.id, id);
    assert.equal(payload.type, failure ? 'error' : 'result');
    if (failure) assert.equal(asRecord(payload.error).code, failure);
    else assert.deepEqual(payload.result, { status: 'ready' });
    record(payload.requestId, 'websocket', failure);
  }

  async function mcp(method: string, parameters: Record<string, unknown>, token: string) {
    const id = ++commandId;
    const response = await fetch(`${ctx.origin}/mcp`, {
      method: 'POST', tls: { ca: ctx.ca }, headers: {
        authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28', 'mcp-method': method,
        ...(method === 'tools/call' ? { 'mcp-name': mcpTool } : {}),
      }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...parameters, _meta: rpcMeta } }),
    });
    const body = await response.text();
    for (const secret of secrets) assert(!body.includes(secret));
    assert.equal(response.status, 200);
    const reply = asRecord(JSON.parse(body));
    assert.equal(reply.id, id);
    return asRecord(reply.result);
  }

  async function checkMcp(failure?: string, project = ctx.project, token = ctx.extensionMcpToken, invalidInput = false) {
    const reply = await mcp('tools/call', { name: mcpTool,
      arguments: { project: { value: project }, ...(invalidInput ? { payload: marker } : {}) } }, token);
    assert.equal(reply.isError, Boolean(failure));
    if (failure) assert.equal(asRecord(asRecord(reply.structuredContent).error).code, failure);
    else assert.deepEqual(reply.structuredContent, { status: 'ready' });
    record(asRecord(reply._meta).requestId, 'mcp', failure);
  }

  async function checkDiscovery(visible: boolean, token = ctx.extensionMcpToken) {
    const result = await mcp('tools/list', {}, token);
    assert(Array.isArray(result.tools));
    const extension = result.tools.map(asRecord).find(tool => tool.name === mcpTool);
    assert.equal(Boolean(extension), visible);
    if (extension) {
      assert.deepEqual(asRecord(extension.inputSchema).required, ['project']);
      const definitions = asRecord(asRecord(extension.outputSchema).$defs);
      const response = asRecord(definitions['example.projectstatus.v1.GetStatusResponse']);
      assert.deepEqual(asRecord(response.properties).status, { type: 'string' });
    }
  }

  async function checkStdioDiscovery() {
    const child = Bun.spawn([ctx.server, '--config', config, 'mcp-stdio'], {
      env: { ...ctx.env, ...ctx.base, CLOUD_MCP_TOKEN: ctx.extensionMcpToken },
      stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
    });
    ctx.services.add(child);
    const reader = child.stdout.getReader();
    const timer = setTimeout(() => child.kill('SIGTERM'), 8_000);
    try {
      await child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: rpcMeta } }) + '\n');
      await child.stdin.flush();
      const decoder = new TextDecoder();
      let line = '';
      while (!line.includes('\n')) {
        const data = await reader.read();
        assert(!data.done, 'MCP stdio fixture exited while listing tools');
        line += decoder.decode(data.value, { stream: true });
      }
      assert(!secrets.some(secret => line.includes(secret)));
      const tools = asRecord(asRecord(JSON.parse(line.split('\n')[0] ?? '')).result).tools;
      assert(Array.isArray(tools) && tools.map(asRecord).some(tool => tool.name === mcpTool));
    } finally {
      clearTimeout(timer);
      reader.releaseLock();
      child.kill('SIGTERM');
      await child.exited;
      ctx.services.delete(child);
    }
  }

  const userToken = resolve(ctx.dir, 'cli-user.token');
  writeFileSync(userToken, ctx.token, { mode: 0o600 });
  const cli = async (project: string, release: string, expected: number, failure?: string) => {
    const child = Bun.spawn([resolve('target/debug/spitzli'), '--endpoint', `https://${ctx.grpcTarget}`,
      '--ca-file', ctx.caPath, '--token-file', userToken, '--output', 'json',
      '__extension-read', 'example.projectstatus.v1', 'status', '--project', project,
      '--manifest', release, '--descriptor', configuration.descriptors], {
      env: ctx.env, stdout: 'pipe', stderr: 'pipe',
    });
    ctx.services.add(child);
    const [exit, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    ctx.services.delete(child);
    assert.equal(exit, expected, error);
    for (const secret of secrets) assert(!out.includes(secret) && !error.includes(secret));
    if (failure) {
      const result = asRecord(JSON.parse(error));
      assert.equal(asRecord(result.failure).code, failure);
      if (result.requestId) record(result.requestId, 'grpc', failure);
    } else {
      assert.deepEqual(JSON.parse(out), { status: 'ready' });
      record(error.match(/^Request ID: ([a-f0-9]{32})$/m)?.[1], 'grpc');
    }
  };

  await ctx.ready();
  const { socket: websocket, ticket } = await openExtensionSocket(ctx);
  secrets.push(ticket);
  await check(403, 'FAILURE_CODE_FORBIDDEN');
  await checkGrpc(GrpcCode.PERMISSION_DENIED, 'FAILURE_CODE_FORBIDDEN');
  await checkSocket(websocket, 'FAILURE_CODE_FORBIDDEN');
  await checkDiscovery(false);
  await checkMcp('FAILURE_CODE_FORBIDDEN');
  const installed = asRecord(JSON.parse(admin('install')));
  const repeated = asRecord(JSON.parse(admin('install')));
  assert.equal(installed.installation, 'example.projectstatus.v1');
  assert.equal(installed.jobs_ready, true);
  assert.match(String(installed.schema), /^spitzli_plugin_[a-f0-9]{32}$/);
  assert.deepEqual(repeated, installed);
  const provisioned: unknown = JSON.parse(ctx.run(
    [ctx.server,'--config',config,'plugin-database','sync'],ctx.base,
  ));
  assert(Array.isArray(provisioned));
  assert.equal(provisioned.length,2);
  assert.equal(new Set(provisioned.map(item=>asRecord(item).schema)).size,2);
  console.log('sandbox: plugin install and sync provision separate PostgreSQL schemas with stable credentials');
  const changedManifest = resolve(ctx.dir, 'changed-manifest.yml');
  const changedConfig = resolve(ctx.dir, 'changed-extension.yml');
  writeFileSync(changedManifest, `# Different manifest fingerprint\n${await Bun.file(manifest).text()}`);
  writeFileSync(changedConfig, JSON.stringify({ extension: { ...configuration, manifest: changedManifest }, plugin_database }));
  const rejected = Bun.spawnSync([ctx.server, '--config', changedConfig, 'extension', 'install'], {
    env: { ...ctx.env, CLOUD_ADMIN_DSN: ctx.adminDsn },
  });
  assert(rejected.exitCode !== 0 && rejected.stderr.toString().includes('installation does not match'));
  admin('grant', ctx.project, 'developer-a');
  admin('grant', ctx.project, 'developer-a');
  assert.equal(ctx.run(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', ctx.base.CLOUD_DSN, '-c',
    'SELECT count(*) FROM project_action_grants']), '0', 'unscoped API session saw an active grant');
  await check(503, 'FAILURE_CODE_OFFERING_UNAVAILABLE');
  await checkGrpc(GrpcCode.UNAVAILABLE, 'FAILURE_CODE_OFFERING_UNAVAILABLE');
  await checkSocket(websocket, 'FAILURE_CODE_OFFERING_UNAVAILABLE');
  await checkDiscovery(false);
  await checkMcp('FAILURE_CODE_OFFERING_UNAVAILABLE');
  admin('enable-provider');
  const ready = await fetch(`http://127.0.0.1:${ctx.providerPort}/readyz`);
  assert.equal(ready.status, 200);
  assert.equal(await ready.text(), 'ok');
  await cli(ctx.project, manifest, 0);
  await cli(ctx.neighbor, manifest, 1, 'FAILURE_CODE_FORBIDDEN');
  await cli(ctx.project, changedManifest, 1, 'FAILURE_CODE_INVALID_INPUT');
  await check(403, 'FAILURE_CODE_FORBIDDEN', ctx.project, ctx.otherToken);
  await check(403, 'FAILURE_CODE_FORBIDDEN', ctx.neighbor);
  await check(400, 'FAILURE_CODE_INVALID_INPUT', ctx.project, ctx.token, `?payload=${marker}`);
  await checkGrpc(GrpcCode.PERMISSION_DENIED, 'FAILURE_CODE_FORBIDDEN', ctx.project, ctx.otherToken);
  await checkGrpc(GrpcCode.PERMISSION_DENIED, 'FAILURE_CODE_FORBIDDEN', ctx.neighbor);
  await checkGrpc(GrpcCode.UNAUTHENTICATED, 'FAILURE_CODE_UNAUTHENTICATED', ctx.project, ctx.mcpToken);
  await checkGrpc(GrpcCode.INVALID_ARGUMENT, 'FAILURE_CODE_INVALID_INPUT', '0');
  const rpc = '/example.projectstatus.v1.ProjectStatus';
  await checkRawGrpc(`${rpc}/GetStatus`, [Buffer.from([0x0a, 0xff])], GrpcCode.INVALID_ARGUMENT);
  await checkRawGrpc(`${rpc}/GetStatus`, [Buffer.alloc(16_385)], GrpcCode.INVALID_ARGUMENT);
  await checkRawGrpc(`${rpc}/GetStatus`, [Buffer.alloc(0), Buffer.alloc(0)], GrpcCode.INVALID_ARGUMENT);
  await checkRawGrpc(`${rpc}/Unregistered`, [Buffer.alloc(0)], GrpcCode.UNIMPLEMENTED);
  const builtIn = create(GetAppRequestSchema, { project: { value: ctx.project }, app: { value: ctx.project } });
  await checkRawGrpc('/spitzli.cloud.v1.Apps/GetApp', [toBinary(GetAppRequestSchema, builtIn)], GrpcCode.NOT_FOUND);
  await checkSocket(websocket, 'FAILURE_CODE_FORBIDDEN', ctx.neighbor);
  await checkSocket(websocket, 'FAILURE_CODE_INVALID_INPUT', ctx.project, true);
  await checkDiscovery(true);
  await checkDiscovery(false, ctx.mcpToken);
  await checkDiscovery(false, ctx.otherExtensionMcpToken);
  const metadata = await fetch(`${ctx.origin}/.well-known/oauth-protected-resource/mcp`, { tls: { ca: ctx.ca } });
  assert(metadata.ok);
  const scopes = asRecord(await metadata.json()).scopes_supported;
  assert(Array.isArray(scopes) && scopes.includes('apps.read') && !scopes.includes(`${socketOperation}.read`));
  await checkMcp('FAILURE_CODE_FORBIDDEN', ctx.neighbor);
  await checkMcp('FAILURE_CODE_FORBIDDEN', ctx.project, ctx.mcpToken);
  await checkMcp('FAILURE_CODE_INVALID_INPUT', ctx.project, ctx.extensionMcpToken, true);
  await checkStdioDiscovery();
  await check(200);
  await checkGrpc(GrpcCode.OK);
  await checkSocket(websocket);
  await checkMcp();
  admin('grant', ctx.project, 'developer-b');
  await checkDiscovery(true, ctx.otherExtensionMcpToken);
  const principal = ctx.run(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', ctx.adminDsn, '-c',
    "SELECT principal FROM identities WHERE subject='developer-a'"]);
  assert(/^[1-9][0-9]{0,18}$/.test(principal));
  const visible = ctx.run(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', ctx.base.CLOUD_DSN, '-c',
    `BEGIN;
     SET LOCAL cloud.principal = '${principal}';
     SELECT count(*) FROM project_action_grants;
     SET LOCAL cloud.extension_discovery_action = '${socketOperation}.read';
     SELECT principal FROM project_action_grants;
     SET LOCAL cloud.project = '${ctx.neighbor}';
     SELECT count(*) FROM project_action_grants;
     ROLLBACK;`]);
  assert.equal(visible, `0\n${principal}\n0`, 'grant discovery escaped its action, principal or project');
  await check(200, undefined, ctx.project, ctx.otherToken);
  await checkGrpc(GrpcCode.OK, undefined, ctx.project, ctx.otherToken);
  const app = await fetch(`${ctx.origin}/v1/projects/${ctx.project}/apps/${ctx.project}`, {
    tls: { ca: ctx.ca }, headers: { authorization: `Bearer ${ctx.otherToken}` },
  });
  assert.equal(app.status, 403, 'the extension grant conferred a built-in project role');
  await app.body?.cancel();
  admin('revoke', ctx.project, 'developer-b');
  await checkDiscovery(false, ctx.otherExtensionMcpToken);
  await check(403, 'FAILURE_CODE_FORBIDDEN', ctx.project, ctx.otherToken);
  await checkGrpc(GrpcCode.PERMISSION_DENIED, 'FAILURE_CODE_FORBIDDEN', ctx.project, ctx.otherToken);
  admin('disable-provider');
  await check(503, 'FAILURE_CODE_OFFERING_UNAVAILABLE');
  await checkGrpc(GrpcCode.UNAVAILABLE, 'FAILURE_CODE_OFFERING_UNAVAILABLE');
  await checkSocket(websocket, 'FAILURE_CODE_OFFERING_UNAVAILABLE');
  await checkDiscovery(false);
  await checkMcp('FAILURE_CODE_OFFERING_UNAVAILABLE');
  admin('enable-provider');
  await checkDiscovery(true);
  admin('revoke', ctx.project, 'developer-a');
  admin('revoke', ctx.project, 'developer-a');
  await check(403, 'FAILURE_CODE_FORBIDDEN');
  await checkGrpc(GrpcCode.PERMISSION_DENIED, 'FAILURE_CODE_FORBIDDEN');
  await checkSocket(websocket, 'FAILURE_CODE_FORBIDDEN');
  await checkDiscovery(false);
  await checkMcp('FAILURE_CODE_FORBIDDEN');
  websocket.close();

  const combinedCore = await coreLogs();
  const grpcOnlyLogs = capture([ctx.server, '--config', config], { ...ctx.base, CLOUD_REST_DISABLED: '1' });
  await ctx.ready();
  const disabledRest = await fetch(`${ctx.origin}/v1/projects/${ctx.project}/extensions/example.projectstatus.v1/status`, {
    tls: { ca: ctx.ca }, headers: { authorization: `Bearer ${ctx.token}` },
  });
  assert.equal(disabledRest.status, 404);
  await disabledRest.body?.cancel();
  admin('grant', ctx.project, 'developer-a');
  await checkGrpc(GrpcCode.OK);
  admin('revoke', ctx.project, 'developer-a');
  await checkGrpc(GrpcCode.PERMISSION_DENIED, 'FAILURE_CODE_FORBIDDEN');

  const grpcOnlyCore = await grpcOnlyLogs();
  const liveOnlyLogs = capture([ctx.server, '--config', config], {
    ...ctx.base, CLOUD_REST_DISABLED: '1', CLOUD_GRPC_DISABLED: '1',
  });
  await ctx.ready();
  const { socket: liveOnlySocket, ticket: liveOnlyTicket } = await openExtensionSocket(ctx);
  secrets.push(liveOnlyTicket);
  admin('grant', ctx.project, 'developer-a');
  await checkSocket(liveOnlySocket);
  await checkDiscovery(true);
  await checkMcp();
  ctx.run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', ctx.adminDsn, '-c', `
    INSERT INTO iam_policies(scope,resource,effect,revision) VALUES ('projects',${ctx.project},'deny',1);
    INSERT INTO iam_bindings(scope,resource,effect,ordinal,principal,extension_permission)
      SELECT 'projects',g.project,'deny',1,g.principal,g.action
      FROM project_action_grants g JOIN identities i ON i.principal=g.principal
      WHERE g.project=${ctx.project} AND i.subject='developer-a' AND g.action='example.projectstatus.v1.status.read';
  `]);
  await checkSocket(liveOnlySocket, 'FAILURE_CODE_FORBIDDEN');
  await checkDiscovery(false);
  await checkMcp('FAILURE_CODE_FORBIDDEN');
  ctx.run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', ctx.adminDsn, '-c', `
    DELETE FROM iam_policies WHERE (scope,resource,effect)=('projects',${ctx.project},'deny');
  `]);
  await checkDiscovery(true);
  admin('revoke', ctx.project, 'developer-a');
  await checkSocket(liveOnlySocket, 'FAILURE_CODE_FORBIDDEN');
  await checkDiscovery(false);
  await checkMcp('FAILURE_CODE_FORBIDDEN');

  admin('enable-iam', ctx.project);
  ctx.run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', ctx.adminDsn, '-c', `
    INSERT INTO iam_roles(id,title,scope,position,release_owned) VALUES ('custom.99001','Extension fixture','workspace',99001,false);
    INSERT INTO iam_custom_roles(id,scope,resource) VALUES ('custom.99001','projects',${ctx.project});
    INSERT INTO iam_role_extension_permissions(role,project,action,position)
      VALUES ('custom.99001',${ctx.project},'example.projectstatus.v1.status.read',1);
    INSERT INTO iam_policies(scope,resource,effect,revision) VALUES ('projects',${ctx.project},'allow',1);
    INSERT INTO iam_bindings(scope,resource,effect,ordinal,principal,role)
      SELECT 'projects',${ctx.project},'allow',1,principal,'custom.99001' FROM identities WHERE subject='developer-a';
  `]);
  await checkSocket(liveOnlySocket);
  await checkDiscovery(true);
  await checkMcp();
  admin('disable-iam', ctx.project);
  await checkSocket(liveOnlySocket, 'FAILURE_CODE_FORBIDDEN');
  await checkDiscovery(false);
  await checkMcp('FAILURE_CODE_FORBIDDEN');
  liveOnlySocket.close();

  const audit = ctx.run(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', ctx.adminDsn, '-c',
    `SELECT json_agg(a ORDER BY a.id) FROM (
      SELECT id, project::text, principal::text, database_operator, event FROM extension_audit
    ) a`]);
  const auditRows: unknown = JSON.parse(audit);
  assert(Array.isArray(auditRows));
  assert.deepEqual(auditRows.map(row => asRecord(row).event), [
    'installed', 'granted', 'provider_enabled', 'granted', 'revoked', 'provider_disabled', 'provider_enabled', 'revoked',
    'granted', 'revoked', 'granted', 'revoked', 'project_iam_enabled', 'project_iam_disabled',
  ]);
  for (const event of auditRows.map(asRecord).filter(row => row.event === 'granted' || row.event === 'revoked')) {
    assert.equal(event.project, ctx.project);
    assert(event.principal && event.database_operator);
  }
  const [liveOnlyCore, provider] = await Promise.all([liveOnlyLogs(), providerLogs()]);
  const core = combinedCore + grpcOnlyCore + liveOnlyCore;
  assert.equal(ctx.run(['sha256sum', ctx.server]), binary);
  const coreRecords = Bun.stripANSI(core).split('\n').filter(line => line.includes('extension invocation'));
  for (const [id, { outcome, transport }] of ids) {
    const record = coreRecords.find(line => line.includes(`request_id="${id}"`) || line.includes(`request_id=${id}`));
    assert(record, `Core log omitted request ${id}`);
    assert(record.includes(`outcome="${outcome}"`) || record.includes(`outcome=${outcome}`));
    assert(record.includes(`transport="${transport}"`) || record.includes(`transport=${transport}`));
    if (outcome === 'ok') assert(record.includes(`project=${ctx.project}`) && /\bprincipal=\d+\b/.test(record));
  }
  const providerRecords = provider.split('\n');
  const received = providerRecords.filter(line => line.includes('project status request received'));
  const expectedCalls = [...ids].filter(([, result]) => result.outcome === 'ok').map(([id]) => id);
  assert.equal(received.length, expectedCalls.length, 'a denied request reached the provider');
  const calls = providerRecords.filter(line => line.includes('project status read'));
  assert.equal(calls.length, expectedCalls.length);
  assert(expectedCalls.every(id => calls.some(line => line.includes(id))));
  assert(calls.every(line => line.includes(`project=${ctx.project}`)));
  for (const secret of secrets) {
    for (const output of [core, provider, audit]) assert(!output.includes(secret), 'extension emitted a credential or payload marker');
  }
  console.log('sandbox: REST, public gRPC, WebSocket and MCP extension passed live grants, discovery, tenant isolation, audit, correlation and redaction');
}
