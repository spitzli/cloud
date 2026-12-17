import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { asRecord } from '../tests/client';
import { apiAudience, type startIssuer } from '../tests/issuer';

type Settings = Record<string, string>;
type Context = {
  dir: string;
  server: string;
  project: string;
  neighbor: string;
  adminDsn: string;
  base: Settings;
  issuer: ReturnType<typeof startIssuer>;
  plugin: string;
  provider: string;
  run(this: void, command: string[], settings?: Settings): string;
  launch(this: void, command: string[], settings: Settings): Promise<unknown>;
  port(this: void): Promise<number>;
  until(this: void, label: string, predicate: () => boolean | Promise<boolean>): Promise<void>;
};

// Installs a plugin from a separate checkout against disposable Core state and calls it like a product user.
export async function testPlugin(ctx: Context) {
  const { dir, server, run, launch, port, until, adminDsn, base, issuer } = ctx;
  const manifest = resolve(ctx.plugin, 'manifest.yml');
  const descriptors = resolve(ctx.plugin, 'descriptor.bin');
  for (const file of [manifest, descriptors, ctx.provider]) assert(existsSync(file), `missing ${file}`);
  run([server, 'validate-extension', manifest, descriptors]);
  const contract = asRecord(JSON.parse(run([server, 'describe-extension', manifest, descriptors])));
  const rest = asRecord(contract.rest).path;
  assert(typeof rest === 'string' && typeof contract.namespace === 'string');
  const [providerPort, corePort, operatorPort] = await Promise.all([port(), port(), port()]);
  const providerToken = randomBytes(32).toString('hex'), operatorToken = randomBytes(32).toString('hex');
  const providerKey = resolve(dir, 'plugin-provider.token'), operatorKey = resolve(dir, 'plugin-operator.token');
  writeFileSync(providerKey, providerToken, { mode: 0o600 });
  writeFileSync(operatorKey, operatorToken, { mode: 0o600 });
  const file = resolve(dir, 'plugin.yml');
  writeFileSync(file, JSON.stringify({ extension: { manifest, descriptors,
    provider_endpoint: `http://127.0.0.1:${providerPort}`, provider_token_file: providerKey } }), { mode: 0o600 });
  const admin = (...args: string[]) => run([server, '--config', file, 'extension', ...args], { ...base, CLOUD_ADMIN_DSN: adminDsn });
  admin('install');
  admin('enable-provider');
  admin('grant', ctx.project, 'developer-a');
  await launch([ctx.provider], { PROVIDER_LISTEN: `127.0.0.1:${providerPort}`, PROVIDER_TOKEN: providerToken });
  await launch([server, '--config', file, 'api'], { ...base, CLOUD_HTTP_LISTEN: `127.0.0.1:${corePort}`, CLOUD_GRPC_DISABLED: '1' });
  const core = `http://127.0.0.1:${corePort}`;
  await until('plugin Core', async () => (await fetch(core + '/healthz')).ok);
  const member = issuer.token('developer-a', apiAudience), outsider = issuer.token('developer-b', apiAudience);
  const call = (project: string, token?: string) => fetch(core + rest.replace('{project_id}', project),
    { headers: token ? { authorization: `Bearer ${token}` } : {} });
  let first: Response | undefined;
  await until('plugin provider', async () => (first = await call(ctx.project, member)).status === 200);
  const before = await first!.text();
  console.log(`sandbox: ${contract.namespace} answered ${before}`);
  const hidden = contract.private === true;
  assert.equal((await call(ctx.project)).status, hidden ? 404 : 401);
  assert.equal((await call(ctx.project, outsider)).status, hidden ? 404 : 403);
  assert.equal((await call(ctx.neighbor, member)).status, 403);
  const tools = asRecord(await (await fetch(`${core}/v1/projects/${ctx.project}/extensions`,
    { headers: { authorization: `Bearer ${member}` } })).json()).items;
  const slots = Array.isArray(contract.ui) ? contract.ui.map(item => asRecord(item).slot) : [];
  assert.equal(Array.isArray(tools) && tools.length, slots.includes('project_tools') ? 1 : 0);

  const configuration = asRecord(contract.configuration);
  if (typeof configuration.message !== 'string') return;
  const configDsn = new URL(adminDsn);
  configDsn.username = 'sandbox_plugin_config';
  configDsn.password = randomBytes(24).toString('hex');
  run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', `CREATE ROLE sandbox_plugin_config LOGIN PASSWORD '${configDsn.password}';
    GRANT USAGE ON SCHEMA public TO sandbox_plugin_config;
    GRANT SELECT ON cloud_schema,installation_config TO sandbox_plugin_config;
    GRANT EXECUTE ON FUNCTION save_installation_config(bigint,jsonb,jsonb,text,text,text[]),
      bound_file_destinations(),read_extension_configuration(text,text,text),
      save_extension_configuration(text,text,text,bigint,jsonb,text) TO sandbox_plugin_config`]);
  await launch([server, '--config', file, 'config-serve'], {
    CLOUD_CONFIG_DSN: configDsn.href, CLOUD_CONFIG_LISTEN: `127.0.0.1:${operatorPort}`, CLOUD_CONFIG_TOKEN_FILE: operatorKey,
  });
  const operator = (value?: object, revision?: string) => fetch(`http://127.0.0.1:${operatorPort}/v1/operator/plugin/default`, {
    method: value ? 'PUT' : 'GET', body: value && JSON.stringify(value), headers: { authorization: `Bearer ${operatorToken}`,
      ...(value ? { 'content-type': 'application/json', 'if-match': revision ?? '' } : {}) },
  });
  await until('plugin configuration API', async () => (await operator()).status === 200);
  const root = asRecord(asRecord(asRecord(configuration.schema).$defs)[configuration.message]);
  const text = Object.entries(asRecord(root.properties)).find(([, schema]) => asRecord(schema).type === 'string')?.[0];
  assert(text, 'the sandbox sets the first string configuration field');
  const marker = `sandbox-${randomBytes(4).toString('hex')}`;
  assert.equal((await operator({ [text]: marker }, '"0"')).status, 200);
  assert.equal((await operator({ [text]: 'stale' }, '"0"')).status, 412);
  const after = await (await call(ctx.project, member)).text();
  console.log(`sandbox: ${contract.namespace} answered ${after} after ${text} was configured`);
  assert(after.includes(marker), 'the provider received the typed configuration');
}
