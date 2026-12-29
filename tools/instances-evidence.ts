import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { asRecord } from '../tests/client';
import { accountAudience, accountClient, type startIssuer } from '../tests/issuer';
import { instancesBrowserEvidence } from './instances-browser';
import { testCustomerOnboarding } from './customer-onboarding-evidence';
import { viewerEvidence } from './viewer-evidence';

type Settings = Record<string, string>;
type Context = {
  dir: string;
  server: string;
  env: Record<string, string | undefined>;
  base: Settings;
  adminDsn: string;
  revealDsn: string;
  operatorRevealDsn: string;
  publicOrigin: string;
  ca: string;
  issuer: ReturnType<typeof startIssuer>;
  ready(this: void): Promise<void>;
  run(this: void, command: string[], settings?: Settings): string;
  launch(this: void, command: string[], settings: Settings): Promise<unknown>;
  port(this: void): Promise<number>;
  until(this: void, label: string, predicate: () => boolean | Promise<boolean>): Promise<void>;
};

// Offerings and instances (ADR 0009): operator catalog, tenant isolation, role
// matrix, generations and jobs, write-only secrets, reveal policy and step-up,
// transfer and archive guards, deletion grace and grants.
export async function testInstances(ctx: Context) {
  const { dir, server, env, base, adminDsn, revealDsn, operatorRevealDsn, publicOrigin, ca, issuer, run, launch, port, until } = ctx;
  // Passwords reach psql through PGPASSWORD or stdin, never its arguments (visible in ps).
  const adminUrl = new URL(adminDsn);
  const pgEnv = { PGPASSWORD: decodeURIComponent(adminUrl.password) };
  adminUrl.password = '';
  const psql = ['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminUrl.href];
  const sql = (statement: string) => run([...psql, '-c', statement], pgEnv);
  const sqlFails = (statement: string) => Bun.spawnSync([...psql, '-c', statement],
    { env: { ...env, ...pgEnv }, stderr: 'pipe' });
  const sqlError = (statement: string) => {
    const result = sqlFails(statement);
    assert.notEqual(result.exitCode, 0, statement);
    return new TextDecoder().decode(result.stderr);
  };
  // A transaction on its own connection that holds its locks while it sleeps; `held` resolves once it sleeps.
  const holding = (statements: string[], seconds = 3, after: string[] = []) => {
    const pause = `SELECT pg_sleep(${seconds})`;
    const child = Bun.spawn([...psql, '-c', 'BEGIN',
      ...statements.flatMap(statement => ['-c', statement]), '-c', pause,
      ...after.flatMap(statement => ['-c', statement]), '-c', 'COMMIT'],
      { env: { ...env, ...pgEnv }, stdout: 'ignore', stderr: 'pipe' });
    const held = until(`held transaction`, () => sql(`SELECT count(*) FROM pg_stat_activity WHERE query='${pause}' AND state='active'`) === '1');
    return { held, exited: child.exited };
  };
  const waitingOnLock = (role: string, label: string) => until(label, () =>
    sql(`SELECT count(*)>0 FROM pg_stat_activity WHERE usename='${role}' AND wait_event_type='Lock'`) === 't');
  // Server output goes to files so the end of the run can scan it for plaintext.
  const logged = (command: string[]) => ['sh', '-c', 'exec "$@" >>"$SPITZLI_EVIDENCE_LOG" 2>&1', 'sh', ...command];
  const apiLog = resolve(dir, 'instances-api.log'), operatorLog = resolve(dir, 'instances-operator.log');

  const portalAudience = 'sandbox-instances-portal', portalClient = 'sandbox-instances-portal-client';
  const staffAudience = 'sandbox-instances-staff', staffClient = 'sandbox-instances-staff-client', staffSubject = 'staff-instances';
  const homeClaim = 'urn:zitadel:iam:user:resourceowner:id';
  const home = { [homeClaim]: 'home' };
  const onboardingSecret = randomBytes(32).toString('hex');
  const runnerToken = randomBytes(32).toString('hex');
  const serviceToken = randomBytes(32).toString('hex');
  const viewerToken = randomBytes(32).toString('hex');
  writeFileSync(resolve(dir, 'onboarding.secret'), onboardingSecret, { mode: 0o600 });
  writeFileSync(resolve(dir, 'runner.secret'), runnerToken, { mode: 0o600 });
  writeFileSync(resolve(dir, 'service.secret'), serviceToken, { mode: 0o600 });
  writeFileSync(resolve(dir, 'viewer.secret'), viewerToken, { mode: 0o600 });
  writeFileSync(resolve(dir, 'instance-k1.key'), randomBytes(32), { mode: 0o600 });
  const bundle = 'services: {app: {image: example.invalid/app:1}}';
  writeFileSync(resolve(dir, 'compose.yml'), bundle);
  const runner = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 503 }) });
  runner.unref();
  const settings = {
    saas_runners: { eu: { endpoint: runner.url.origin, token_file: 'runner.secret' } },
    saas: { engine: 'compose', artifact: 'compose.yml', sha256: createHash('sha256').update(bundle).digest('hex'),
      endpoint: runner.url.origin, token_file: 'runner.secret' },
    organization_only: true,
    instance_delete_grace_seconds: 43200,
    instance_delete_grace_min_seconds: 7200,
    instance_delete_grace_max_seconds: 172800,
    organization_onboarding_identity: { audience: portalAudience, client_id: portalClient, userinfo_url: `${issuer.origin}/userinfo` },
    organization_onboarding_token_file: 'onboarding.secret',
    // Home organization accounts, plus accounts of linked or invited provider organizations.
    accounts: { audience: accountAudience, client_id: accountClient, userinfo_url: `${issuer.origin}/userinfo`,
      required_userinfo_claim: { name: homeClaim, value: 'home' }, admit_linked_organizations: true },
    instance_secrets: { active: 'k1', keys: { k1: 'instance-k1.key' } },
    database_viewer: { views_domain: 'views.example.invalid', token_file: 'viewer.secret' },
  };
  const apiConfig = resolve(dir, 'instances.yml');
  const operatorConfig = resolve(dir, 'instances-operator.yml');
  writeFileSync(apiConfig, JSON.stringify(settings));
  writeFileSync(operatorConfig, JSON.stringify({ ...settings, operator_identity: {
    issuer: issuer.origin, audience: staffAudience, client_id: staffClient, subjects: [staffSubject],
    userinfo_url: `${issuer.origin}/userinfo`, required_userinfo_claim: { name: homeClaim, value: 'staff' } } }));
  // The viewer plugin's internal endpoints listen apart from the public API (ADR 0010).
  const viewerAddress = `127.0.0.1:${await port()}`;
  await launch(logged([server, '--config', apiConfig, 'api']),
    { ...base, CLOUD_GRPC_DISABLED: '1', CLOUD_REVEAL_DSN: revealDsn, CLOUD_VIEWER_LISTEN: viewerAddress, SPITZLI_EVIDENCE_LOG: apiLog });
  await ctx.ready();

  // Production grants: the configuration role runs the operator catalog and views,
  // only spitzli_reveal runs the two reveal functions.
  const configDsn = new URL(adminDsn);
  configDsn.username = 'sandbox_instances_config';
  configDsn.password = randomBytes(24).toString('hex');
  const configRole = Bun.spawnSync([...psql, '-1'], { env: { ...env, ...pgEnv }, stdout: 'ignore', stdin: Buffer.from(
    `CREATE ROLE sandbox_instances_config LOGIN PASSWORD '${configDsn.password}';
    GRANT USAGE ON SCHEMA public TO sandbox_instances_config;
    GRANT SELECT ON cloud_schema,installation_config TO sandbox_instances_config;
    GRANT EXECUTE ON FUNCTION read_plugin_control(),plugin_control_receipt(text,text),apply_plugin_control(bigint,text,text,text,text,text,jsonb),read_billing_policy(),change_billing_policy(bigint,jsonb,text),persist_billing_decision(bigint,bigint,text,jsonb),read_saas_control(),change_saas_control(bigint,text,text,jsonb,bytea,text),
      save_installation_config(bigint,jsonb,jsonb,text,text,text[]),bound_file_destinations(),
      claim_maylily_window(), operator_list_offerings(),operator_create_offering(text,text,text,boolean,text),
      operator_edit_offering(bigint,integer,text,text,boolean,boolean,text),
      operator_add_offering_revision(bigint,jsonb,text),operator_activate_offering_revision(bigint,integer,text,boolean),
      operator_list_instances(text,text,bigint,bigint),operator_read_instance(bigint),
      operator_read_instance_viewer(bigint),operator_grant_instance_viewer(bigint,text,text,boolean),
      operator_revoke_instance_viewer(bigint,text),operator_instance_viewer_ticket(bigint,bytea,text,text),
      read_operator_iam(),operator_revoke_unlisted_viewer_grants(text,text[],text) TO sandbox_instances_config;`) });
  assert.equal(configRole.exitCode, 0, 'create the configuration role');
  const operatorAddress = `127.0.0.1:${await port()}`;
  const serviceAddress = `127.0.0.1:${await port()}`;
  const operatorEnv = { CLOUD_CONFIG_DSN: configDsn.href, CLOUD_CONFIG_LISTEN: operatorAddress };
  run([server, '--config', apiConfig, 'config-import'], operatorEnv);
  await launch(logged([server, '--config', operatorConfig, 'config-serve']),
    { ...operatorEnv, CLOUD_OPERATOR_REVEAL_DSN: operatorRevealDsn, SPITZLI_EVIDENCE_LOG: operatorLog });
  // A second Operator API with the shared service token: it may read, never change the catalog or reveal.
  await launch(logged([server, '--config', apiConfig, 'config-serve']), { ...operatorEnv,
    CLOUD_CONFIG_LISTEN: serviceAddress, CLOUD_CONFIG_TOKEN_FILE: resolve(dir, 'service.secret'),
    CLOUD_OPERATOR_REVEAL_DSN: operatorRevealDsn, SPITZLI_EVIDENCE_LOG: operatorLog });
  // Each process refuses the other's reveal login: the API never runs the operator reveal and vice versa.
  const refused = (command: string[], settings: Settings) => {
    const result = Bun.spawnSync(command, { env: { ...env, ...settings }, stdout: 'ignore', stderr: 'pipe', timeout: 60_000 });
    assert.notEqual(result.exitCode, 0, command.at(-1));
    return new TextDecoder().decode(result.stderr);
  };
  assert.match(refused([server, '--config', apiConfig, 'api'], { ...base, CLOUD_GRPC_DISABLED: '1',
    CLOUD_HTTP_LISTEN: `127.0.0.1:${await port()}`, CLOUD_REVEAL_DSN: operatorRevealDsn }), /restricted spitzli_reveal database login/);
  assert.match(refused([server, '--config', operatorConfig, 'config-serve'], { ...operatorEnv,
    CLOUD_CONFIG_LISTEN: `127.0.0.1:${await port()}`, CLOUD_OPERATOR_REVEAL_DSN: revealDsn }),
    /restricted spitzli_operator_reveal database login/);
  const invalidConfig = resolve(dir, 'invalid-grace.yml');
  writeFileSync(invalidConfig, JSON.stringify({ ...settings, instance_delete_grace_max_seconds: 3600 }));
  assert.match(refused([server, '--config', invalidConfig, 'api'], { ...base, CLOUD_GRPC_DISABLED: '1',
    CLOUD_HTTP_LISTEN: `127.0.0.1:${await port()}`, CLOUD_REVEAL_DSN: revealDsn }), /instance_delete_grace_max_seconds/);
  assert.match(refused([server, '--config', invalidConfig, 'config-serve'], { ...operatorEnv,
    CLOUD_CONFIG_LISTEN: `127.0.0.1:${await port()}`, CLOUD_CONFIG_TOKEN_FILE: resolve(dir, 'service.secret') }),
  /instance_delete_grace_max_seconds/);
  const staff = issuer.userInfoToken(staffSubject, staffAudience, { azp: staffClient },
    { email_verified: true, [homeClaim]: 'staff' });
  const now = () => Math.floor(Date.now() / 1000);
  const stepUp = (claims: Record<string, unknown> = {}, subject = staffSubject) =>
    issuer.token(subject, staffClient, undefined, 300, { azp: staffClient, auth_time: now() - 30, amr: ['pwd', 'mfa'], ...claims });
  const operatorAt = (address: string) => (path: string, body?: unknown, token = staff, headers: Record<string, string> = {}) =>
    fetch(`http://${address}/v1/operator${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const operator = operatorAt(operatorAddress);
  const service = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => fetch(`http://${serviceAddress}/v1/operator${path}`, {
    method,
    headers: { authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  await until('operator API', async () => (await operator('/offerings')).ok);
  await until('service operator API', async () => (await service('/offerings')).ok);

  // Grants: spitzli_api holds no table privileges and runs only its API functions;
  // internal helpers, ciphertext readers and both reveal functions stay out of reach.
  const instanceTables = `ARRAY['offerings','offering_revisions','offering_events','instance_reserved_slugs','instances',
    'instance_reserved_prefixes','instance_delete_resumes',
    'instance_values','instance_secrets','instance_secret_events','instance_jobs','instance_job_tokens',
    'instance_viewer_grants','instance_viewer_tickets','instance_viewer_sessions','instance_viewer_events']`;
  assert.equal(sql(`SELECT count(*) FROM unnest(${instanceTables}) t CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE',
    'DELETE','TRUNCATE','REFERENCES','TRIGGER']) p CROSS JOIN unnest(ARRAY['spitzli_api','spitzli_reveal',
    'spitzli_operator_reveal','spitzli_worker']) r WHERE has_table_privilege(r,t,p)`), '0');
  const executable = (role: string) => sql(`SELECT string_agg(p.proname,',' ORDER BY p.proname) FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.prosecdef
      AND (p.proname ~ '(instance|offering)' OR p.proname IN ('next_cloud_id','enqueue_saas'))
      AND has_function_privilege('${role}',p.oid,'EXECUTE')`);
  assert.equal(executable('spitzli_api'), ['admit_instance_viewer_session', 'burn_instance_viewer_ticket', 'cancel_instance_delete',
    'change_instance', 'create_instance', 'customer_instance_viewer_ticket', 'delete_instance', 'end_instance_viewer_session',
    'instance_offering', 'instance_project', 'instance_projects', 'instance_slug_reserved_prefix', 'lift_instance_viewer_block', 'list_catalog_offerings',
    'list_instance_secret_events', 'list_instance_viewer_events', 'list_instances', 'lock_instance', 'read_instance',
    'read_instance_viewer', 'record_instance_viewer_open', 'redeem_instance_viewer_ticket', 'revoke_instance_viewer_grant',
    'set_instance_viewer_operator_access'].join(','));
  assert.equal(executable('spitzli_reveal'), 'reveal_instance_secret');
  assert.equal(executable('spitzli_operator_reveal'), 'operator_reveal_instance_secret');
  assert.equal(executable('spitzli_worker'), ['claim_instance_job', 'consume_instance_job_token', 'finish_instance_job',
    'instance_job_artifact', 'instance_job_entries', 'instance_job_secrets', 'mint_instance_job_token',
    'store_instance_generated'].join(','));

  const onboardRequest = async (subject: string, slug: string) => {
    const portal = issuer.userInfoToken(subject, portalAudience, { azp: portalClient, client_id: portalClient },
      { email_verified: true, email: `${subject}@example.invalid` });
    return fetch(`${publicOrigin}/internal/v1/organization-onboarding`, {
      method: 'POST', tls: { ca }, headers: { authorization: `Bearer ${portal}`, 'content-type': 'application/json',
        'x-spitzli-onboarding-token': onboardingSecret },
      body: JSON.stringify({ operationKey: `instances-${slug}-0001`, name: slug, slug, workspace: 'Main', project: 'Main' }),
    });
  };
  const onboard = async (subject: string, slug: string) => {
    const response = await onboardRequest(subject, slug);
    assert.equal(response.status, 200, `onboarding ${slug}`);
    const receipt = asRecord(await response.json());
    return { org: String(receipt.organization), project: String(receipt.project),
      principal: sql(`SELECT principal FROM identities WHERE subject='${subject}'`),
      token: issuer.accountToken(subject, true, {}, `${subject}@example.invalid`, home) };
  };
  const a = await onboard('instances-owner-a', 'acme');
  const b = await onboard('instances-owner-b', 'beta');
  assert.equal(sql('SELECT count(*) FROM instances'), '0', 'no SaaS offering yet');

  // Operator catalog: a named staff member creates, adds and activates; the service token cannot.
  const saasSnapshot = asRecord(await (await operator('/saas')).json());
  assert.equal(saasSnapshot.namedStaff, true);
  assert.equal(asRecord(await (await service('/saas')).json()).namedStaff, false);
  const pin = String(saasSnapshot.active);
  const spec = {
    schema: 1,
    branding: { display_name: 'Team Portal' },
    fields: [
      { id: 'tenant', label: 'Mandanten-ID', type: 'uuid', edit: ['org_admin', 'operator'], target: 'env.ENTRA_TENANT_ID' },
      { id: 'client_secret', type: 'text', secret: true, edit: ['org_admin', 'operator_with_reason'],
        reveal: 'none', target: 'env.ENTRA_CLIENT_SECRET' },
    ],
    generated: [{ id: 'breakglass', label: 'Notfallpasswort', kind: 'password(18)', reveal: 'org_admin_once', operator: 'reveal_with_reason',
      deliver: 'bcrypt(12) -> env.BREAKGLASS_PASSWORD_HASH' }],
    derived: [{ target: 'env.ENTRA_REDIRECT_URI', value: 'https://{host}/api/auth/callback' }],
    deploy: { engine: 'compose', plan: pin },
    target: { runner: 'eu', vm_profile: 'cx22', address_domain: 'apps.example.invalid' },
    // The database viewer is never part of a SaaS-mode offering (ADR 0010, tools/viewer-evidence.ts).
    tools: [{ id: 'status-page', theme: 'default' }],
  };
  assert.equal((await operator('/offerings', { slug: 'pachtify', name: 'Pachtify', visibility: 'catalog' },
    issuer.accountToken('instances-owner-a'))).status, 401);
  assert.equal((await service('/offerings', { slug: 'pachtify', name: 'Pachtify', visibility: 'catalog', saasMode: true })).status, 403);
  const created = await operator('/offerings', { slug: 'pachtify', name: 'Pachtify', visibility: 'catalog', saasMode: true });
  assert.equal(created.status, 201);
  const offering = String(asRecord(await created.json()).id);
  assert.equal((await operator('/offerings', { slug: 'other', name: 'Other', visibility: 'catalog', saasMode: true })).status, 409);
  for (const delete_grace of [0, 7199, 172801, '24h']) {
    assert.equal((await operator(`/offerings/${offering}/revisions`, { spec: { ...spec, lifecycle: { delete_grace } } })).status, 400);
  }
  for (const bad of [{ ...spec, script: 'x' }, { ...spec, deploy: { engine: 'helm', plan: pin } },
    { ...spec, target: { ...spec.target, runner: 'unknown' } },
    { ...spec, derived: [{ target: 'env.X', value: '{field:client_secret}' }] },
    { ...spec, generated: [{ ...spec.generated[0], kind: 'password(80)' }] }]) {
    assert.equal((await operator(`/offerings/${offering}/revisions`, { spec: bad })).status, 400);
  }
  assert.equal((await service(`/offerings/${offering}/revisions`, { spec })).status, 403);
  const revision = await operator(`/offerings/${offering}/revisions`, { spec });
  assert.equal(revision.status, 201);
  assert.equal(asRecord(await revision.json()).revision, 1);
  // A later revision may not reclassify an ID: secret to plain, another type, or generated to field.
  const [tenantField, secretField] = spec.fields;
  for (const reclassified of [
    { ...spec, fields: [tenantField, { ...secretField, secret: false, reveal: undefined }] },
    { ...spec, fields: [{ ...tenantField, type: 'text' }, secretField] },
    { ...spec, generated: [], fields: [...spec.fields, { id: 'breakglass', type: 'text', secret: true, edit: ['org_admin'],
      target: 'env.BREAKGLASS' }] },
  ]) {
    assert.equal((await operator(`/offerings/${offering}/revisions`, { spec: reclassified })).status, 409);
  }
  const instancesOf = (org: string, token: string, path = '', init: RequestInit = {}) =>
    fetch(`${publicOrigin}/v1/account/organizations/${org}/instances${path}`, { ...init, tls: { ca },
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  const post = (org: string, token: string, path: string, body: unknown, method = 'POST') =>
    instancesOf(org, token, path, { method, body: JSON.stringify(body) });
  const tenant = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
  const clientSecret = `client-${randomBytes(12).toString('hex')}`;
  const input = { project: a.project, offering: 'pachtify', slug: 'acme-prod', revision: 1,
    values: { tenant, client_secret: clientSecret } };
  assert.equal((await post(a.org, a.token, '', input)).status, 400, 'unapproved revision is invisible');
  assert.equal((await service(`/offerings/${offering}/revisions/1/activate`, {})).status, 403);
  assert.equal(sql(`SELECT count(*) FROM offering_revisions WHERE approved_at IS NOT NULL`), '0');
  const activated = await operator(`/offerings/${offering}/revisions/1/activate`, {});
  assert.equal(activated.status, 200);
  assert.equal(sql(`SELECT approved_by_issuer||' '||approved_by_subject FROM offering_revisions WHERE offering=${offering}`),
    `${issuer.origin} ${staffSubject}`);
  // Every activation is an event with the staff identity and the request ID of the call.
  assert.match(activated.headers.get('x-request-id') ?? '', /^[0-9a-f]{32}$/);
  assert.equal(sql(`SELECT string_agg(revision||' '||action||' '||staff_issuer||' '||staff_subject||' '||request_id,',')
    FROM offering_events WHERE offering=${offering}`), `1 activate ${issuer.origin} ${staffSubject} ${activated.headers.get('x-request-id')}`);
  assert(sqlFails(`UPDATE offering_revisions SET spec=spec||'{"x":1}' WHERE offering=${offering}`).exitCode !== 0);
  assert.equal((await service('/offerings')).status, 200, 'the service token still reads');

  const editPath = `/offerings/${offering}`;
  assert.equal((await service(editPath, { expectedVersion: 2, saasMode: false }, 'PATCH')).status, 403);
  const editMode = (expectedVersion: number, saasMode: boolean, path = editPath) =>
    fetch(`http://${operatorAddress}/v1/operator${path}`, {
      method: 'PATCH', headers: { authorization: `Bearer ${staff}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedVersion, saasMode }),
    });
  const refusedDisable = await editMode(2, false);
  assert.equal(refusedDisable.status, 409);
  assert.equal(asRecord(await refusedDisable.json()).code, 'saasPlanActive');
  sql('UPDATE saas_control SET active=NULL');
  const edits = await Promise.all([editMode(2, false), editMode(2, false)]);
  assert.deepEqual(edits.map(r => r.status).sort(), [200, 409]);
  assert.equal(asRecord(await edits.find(r => r.status === 409)!.json()).code, 'offeringVersion');
  sql(`UPDATE saas_control SET active='${pin}'`);
  const enabled = await editMode(3, true);
  assert.equal(enabled.status, 200);
  assert.equal(asRecord(await enabled.json()).version, 4);
  assert.equal(sql(`SELECT request_id FROM offering_events WHERE offering=${offering} AND changes->'saasMode'->>'new'='true'`),
    enabled.headers.get('x-request-id'));

  // Customer catalog: fields, generated IDs with the customer reveal policy, tools and branding only.
  const catalog = (org: string, token: string) => fetch(`${publicOrigin}/v1/account/organizations/${org}/offerings`,
    { tls: { ca }, headers: { authorization: `Bearer ${token}` } });
  const offered = asRecord(await (await catalog(a.org, a.token)).json()).offerings as Record<string, unknown>[];
  assert.equal(offered[0]?.deleteGraceSeconds, 43200);
  assert.deepEqual(offered.map(item => [item.slug, item.name, item.revision]), [['pachtify', 'Pachtify', 1]]);
  const customerSpec = asRecord(offered[0]?.spec);
  assert.deepEqual(Object.keys(customerSpec).sort(), ['branding', 'fields', 'generated', 'schema', 'tools']);
  assert.deepEqual(customerSpec.generated, [{ id: 'breakglass', label: 'Notfallpasswort', reveal: 'org_admin_once' }]);
  assert.deepEqual(customerSpec.tools, [{ id: 'status-page' }]);
  for (const field of customerSpec.fields as Record<string, unknown>[]) {
    assert.equal(field.label, field.id === 'tenant' ? 'Mandanten-ID' : undefined);
    assert(Object.keys(field).every(key => ['id', 'label', 'type', 'secret', 'edit', 'reveal'].includes(key)), JSON.stringify(field));
  }
  for (const hidden of [pin, 'cx22', 'ENTRA_', 'bcrypt', 'reveal_with_reason', 'compose', '{host}', 'password(18)']) {
    assert.equal(JSON.stringify(offered).includes(hidden), false, `catalog exposes ${hidden}`);
  }
  assert.equal((await catalog(a.org, b.token)).status, 404);

  // Create: the organization comes from the path and project, never the body; slugs and values are validated.
  assert.equal((await post(a.org, a.token, '', { ...input, organization: b.org })).status, 422);
  assert.equal((await post(a.org, a.token, '', { ...input, revision: undefined })).status, 422);
  assert.equal((await post(b.org, a.token, '', input)).status, 404);
  assert.equal((await post(a.org, a.token, '', { ...input, project: b.project })).status, 403);
  for (const reserved of ['admin', 'wpad', 'autodiscover', 'mta-sts', 'ns1']) {
    assert.equal((await post(a.org, a.token, '', { ...input, slug: reserved })).status, 409, reserved);
  }
  sql("INSERT INTO instance_reserved_prefixes VALUES ('vendor-')");
  for (const slug of ['spitzli-test', 'vendor-shop']) {
    const rejected = await post(a.org, a.token, '', { ...input, slug });
    assert.equal(rejected.status, 400);
    assert.equal(asRecord(asRecord(await rejected.json()).failure).field, 'reservedSlugPrefix');
    assert.equal((await onboardRequest('instances-prefix', slug)).status, 400);
    assert.equal(sql(`SELECT count(*) FROM organizations WHERE slug='${slug}'`), '0');
    assert.equal(sql(`SELECT instance_slug_allowed('${slug}')`), 'f');
  }
  assert.equal(sql("SELECT instance_slug_allowed('my-spitzli-test')"), 't');
  // i<digits> is the SaaS onboarding fallback and never available to customers.
  assert.equal(sql(`SELECT string_agg(instance_slug_allowed(s)::text,',') FROM unnest(ARRAY['i42','i1234567890','i42x','ibm']) s`),
    'false,false,true,true');
  for (const malformed of ['xn--acme', 'ab', 'Acme', 'acme-', '1acme', 'a'.repeat(41), 'i123456']) {
    assert.equal((await post(a.org, a.token, '', { ...input, slug: malformed })).status, 400, malformed);
  }
  for (const values of [{ tenant: 'nope' }, { breakglass: 'chosen' }, { tenant, client_secret: 'line\nbreak' },
    { tenant, client_secret: 'x'.repeat(5000) }]) {
    assert.equal((await post(a.org, a.token, '', { ...input, values })).status, 400, JSON.stringify(values).slice(0, 40));
  }
  assert.equal((await post(a.org, a.token, '', { ...input, revision: 2 })).status, 412, 'stale offering revision');
  const createdInstance = await post(a.org, a.token, '', input);
  assert.equal(createdInstance.status, 201);
  const receipt = asRecord(await createdInstance.json());
  assert.deepEqual(Object.keys(receipt).sort(), ['desiredGeneration', 'id', 'state'], 'mutations return a receipt');
  const id = String(receipt.id);
  assert.equal(receipt.state, 'provisioning');
  assert.equal(receipt.desiredGeneration, 1);
  const instance = asRecord(await (await instancesOf(a.org, a.token, `/${id}`)).json());
  assert.equal(instance.organization, a.org);
  assert.equal(instance.deleteGraceSeconds, 43200);
  assert.equal(instance.address, 'acme-prod.apps.example.invalid');
  assert.deepEqual(instance.values, { tenant });
  assert.deepEqual(Object.keys(asRecord(instance.spec)).sort(), ['branding', 'fields', 'generated', 'schema', 'tools']);
  assert.equal(JSON.stringify(instance).includes(clientSecret), false);
  assert.equal((await post(a.org, a.token, '', input)).status, 409, 'slug is unique');
  assert.equal(sql(`SELECT organization FROM instances WHERE id=${id}`), a.org);
  const jobs = (instanceId: string) => sql(`SELECT string_agg(kind||':'||generation||':'||coalesce(outcome,'-'),',' ORDER BY id)
    FROM instance_jobs WHERE instance=${instanceId}`);
  assert.equal(jobs(id), 'apply:1:-');

  // Cross-organization reads and writes are invisible, also to a member of both organizations on the wrong path.
  const list = asRecord(await (await instancesOf(a.org, a.token)).json());
  assert.deepEqual((list.items as unknown[]).map(item => asRecord(item).id), [id]);
  assert.equal(asRecord((list.items as unknown[])[0]).offeringName, 'Team Portal');
  assert.equal(instance.offeringName, 'Team Portal');
  assert.equal((await instancesOf(a.org, b.token)).status, 404);
  assert.deepEqual(asRecord(await (await instancesOf(b.org, b.token)).json()).items, []);
  sql(`INSERT INTO organization_memberships(organization,principal,role) VALUES (${b.org},${a.principal},'member')`);
  const crossPaths = [
    [`/${id}`, 'GET', undefined],
    [`/${id}/values`, 'PATCH', { expectedGeneration: 1, values: { tenant } }],
    [`/${id}/secrets/breakglass/reveal`, 'POST', undefined],
    [`/${id}/secrets/breakglass/regenerate`, 'POST', { expectedGeneration: 1 }],
    [`/${id}/secret-events`, 'GET', undefined],
    [`/${id}/cancel-delete`, 'POST', undefined],
    [`/${id}`, 'DELETE', { confirm: 'acme-prod' }],
  ] as const;
  for (const [org, token] of [[a.org, b.token], [b.org, b.token], [b.org, a.token]] as const) {
    for (const [path, method, body] of crossPaths) {
      const response = await instancesOf(org, token, path, { method, body: body && JSON.stringify(body) });
      assert.equal(response.status, 404, `cross-organization ${method} ${path}`);
    }
  }
  assert.equal((await post(b.org, a.token, '', { ...input, slug: 'acme-wrong-org' })).status, 404, 'project of another organization');

  // Creation locks the project-workspace-organization chain: a transfer started meanwhile waits for it and is
  // then refused, so the new instance never ends up in a workspace of another organization.
  const bWorkspace = sql(`SELECT workspace FROM projects WHERE id=${b.project}`);
  const race = holding([`SELECT set_config('cloud.issuer','${issuer.origin}',true),set_config('cloud.subject','instances-owner-b',true),
      set_config('cloud.principal','${b.principal}',true),set_config('cloud.project','${b.project}',true)`,
    `SELECT create_instance(9300000000000001,${b.org},${offering},1,'beta-race','{}','{}','{}','{}','{}','{}','${'0'.repeat(31)}f')`]);
  await race.held;
  assert.match(sqlError(`UPDATE workspace_ownership SET organization=${a.org} WHERE workspace=${bWorkspace}`), /Instances keep their project/);
  assert.equal(await race.exited, 0);
  assert.equal(sql(`SELECT count(*) FROM instances i JOIN projects p ON p.id=i.project JOIN workspace_ownership w ON w.workspace=p.workspace
    WHERE i.id=9300000000000001 AND w.organization=i.organization`), '1');
  sql(`DELETE FROM instance_jobs WHERE instance=9300000000000001; DELETE FROM instance_secret_events WHERE instance=9300000000000001;
    DELETE FROM instances WHERE id=9300000000000001`);

  // Role matrix: organization members with project.admin, project.deployer or project.reader read only.
  const members = { admin: 'project.admin', deployer: 'project.deployer', reader: 'project.reader' } as const;
  const memberIds = { admin: '9100000000000001', deployer: '9100000000000002', reader: '9100000000000003' } as const;
  sql(`INSERT INTO principals(id,kind) VALUES ${Object.values(memberIds).map(p => `(${p},'user')`).join(',')};
    INSERT INTO identities(issuer,subject,principal) VALUES ${Object.entries(memberIds)
      .map(([name, p]) => `('${issuer.origin}','instances-member-${name}',${p})`).join(',')};
    INSERT INTO organization_memberships(organization,principal,role) VALUES ${Object.values(memberIds)
      .map(p => `(${a.org},${p},'member')`).join(',')};
    INSERT INTO iam_policies(scope,resource,effect,revision) VALUES ('projects',${a.project},'allow',1) ON CONFLICT DO NOTHING;
    INSERT INTO iam_bindings(scope,resource,effect,ordinal,principal,role) VALUES ${Object.entries(members)
      .map(([name, role], index) => `('projects',${a.project},'allow',${900 + index},${memberIds[name as keyof typeof memberIds]},'${role}')`).join(',')};`);
  for (const name of Object.keys(members) as (keyof typeof members)[]) {
    const token = issuer.accountToken(`instances-member-${name}`, true, {}, `instances-member-${name}@example.invalid`, home);
    assert.equal((await instancesOf(a.org, token, `/${id}`)).status, 200, `${name} reads`);
    assert.equal((await post(a.org, token, '', { ...input, slug: `acme-${name}` })).status, 403, `${name} create`);
    assert.equal((await post(a.org, token, `/${id}/values`, { expectedGeneration: 1, values: { tenant } }, 'PATCH')).status, 403,
      `${name} change`);
    assert.equal((await post(a.org, token, `/${id}/secrets/breakglass/regenerate`, { expectedGeneration: 1 })).status, 403,
      `${name} regenerate`);
    assert.equal((await post(a.org, token, `/${id}/secrets/breakglass/reveal`, {})).status, 403, `${name} reveal`);
    assert.equal((await post(a.org, token, `/${id}`, { confirm: 'acme-prod' }, 'DELETE')).status, 403, `${name} delete`);
  }
  assert.equal(sql(`SELECT desired_generation||':'||state FROM instances WHERE id=${id}`), '1:provisioning');
  assert.equal(sql(`SELECT count(*) FROM instance_secret_events WHERE instance=${id} AND action='reveal'`), '0');

  // Reveal policy: none stays write-only; generated break-glass reveals once, then only regenerates.
  assert.equal((await post(a.org, a.token, `/${id}/secrets/client_secret/reveal`, {})).status, 403);
  const first = await post(a.org, a.token, `/${id}/secrets/breakglass/reveal`, {});
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const breakglass = String(asRecord(await first.json()).value);
  assert.match(breakglass, /^[A-Za-z0-9]{18}$/);
  assert.equal((await post(a.org, a.token, `/${id}/secrets/breakglass/reveal`, {})).status, 409);
  assert.equal((await post(a.org, a.token, `/${id}/secrets/breakglass/regenerate`, { expectedGeneration: 0 })).status, 412);
  const regenerated = await post(a.org, a.token, `/${id}/secrets/breakglass/regenerate`, { expectedGeneration: 1 });
  assert.equal(regenerated.status, 200);
  assert.deepEqual(asRecord(await regenerated.json()), { id, state: 'provisioning', desiredGeneration: 2 });

  // Ciphertext moved to another field or revision does not open; nothing is consumed or recorded.
  const events = () => sql(`SELECT count(*) FROM instance_secret_events WHERE instance=${id}`);
  const before = events();
  const saved = sql(`SELECT key_id||','||encode(nonce,'hex')||','||encode(ciphertext,'hex')||','||revision
    FROM instance_secrets WHERE instance=${id} AND field='breakglass'`).split(',');
  sql(`UPDATE instance_secrets s SET key_id=o.key_id,nonce=o.nonce,ciphertext=o.ciphertext FROM instance_secrets o
    WHERE (s.instance,s.field)=(${id},'breakglass') AND (o.instance,o.field)=(${id},'client_secret')`);
  assert.equal((await post(a.org, a.token, `/${id}/secrets/breakglass/reveal`, {})).status, 503, 'swapped field');
  sql(`UPDATE instance_secrets SET key_id='${saved[0]}',nonce=decode('${saved[1]}','hex'),ciphertext=decode('${saved[2]}','hex'),
    revision=revision+1 WHERE instance=${id} AND field='breakglass'`);
  assert.equal((await post(a.org, a.token, `/${id}/secrets/breakglass/reveal`, {})).status, 503, 'other revision');
  sql(`UPDATE instance_secrets SET revision=${saved[3]} WHERE instance=${id} AND field='breakglass'`);
  assert.equal(events(), before, 'failed opens record nothing');
  assert.equal(sql(`SELECT revealed_at IS NULL FROM instance_secrets WHERE instance=${id} AND field='breakglass'`), 't');

  // The reveal keeps its IAM authorization locked until it committed: a policy change (here its exclusive
  // project policy lock) started while the reveal waits for the secret row waits for the reveal.
  const secretHold = holding([`SELECT 1 FROM instance_secrets WHERE instance=${id} AND field='breakglass' FOR UPDATE`]);
  await secretHold.held;
  const lockedReveal = post(a.org, a.token, `/${id}/secrets/breakglass/reveal`, {});
  await waitingOnLock('sandbox_reveal', 'reveal waits for the secret row');
  const revoke = Bun.spawn([...psql, '-c', 'BEGIN', '-c',
    `SELECT pg_advisory_xact_lock(iam_policy_lock_key('projects',${a.project}))`, '-c', 'COMMIT'],
    { env: { ...env, ...pgEnv }, stdout: 'ignore' });
  await until('policy change waits for the reveal', () => sql(`SELECT count(*) FROM pg_stat_activity
    WHERE query LIKE 'SELECT pg_advisory_xact_lock(%' AND wait_event_type='Lock'`) === '1');
  assert.equal(await secretHold.exited, 0);
  assert.equal((await lockedReveal).status, 200);
  assert.equal(await revoke.exited, 0);
  sql(`UPDATE instance_secrets SET revealed_at=NULL WHERE instance=${id} AND field='breakglass'`);

  // Concurrent reveals of a reveal-once secret: exactly one wins.
  const racing = await Promise.all([0, 1, 2].map(() => post(a.org, a.token, `/${id}/secrets/breakglass/reveal`, {})));
  assert.deepEqual(racing.map(response => response.status).sort(), [200, 409, 409]);
  const winner = racing.find(response => response.status === 200);
  const second = String(asRecord(await winner?.json()).value);
  assert.match(second, /^[A-Za-z0-9]{18}$/);
  assert.notEqual(second, breakglass);

  // Values: typed, write-only secrets, generation bump and a superseding apply job.
  const rotatedSecret = `client-${randomBytes(12).toString('hex')}`;
  assert.equal((await post(a.org, a.token, `/${id}/values`, { expectedGeneration: 2, values: { tenant: 5 } }, 'PATCH')).status, 400);
  assert.equal((await post(a.org, a.token, `/${id}/values`, { expectedGeneration: 1, values: { tenant } }, 'PATCH')).status, 412);
  assert.equal((await post(a.org, a.token, `/${id}/values`,
    { expectedGeneration: Number.MAX_SAFE_INTEGER, values: { tenant } }, 'PATCH')).status, 412);
  const changed = await post(a.org, a.token, `/${id}/values`,
    { expectedGeneration: 2, values: { client_secret: rotatedSecret } }, 'PATCH');
  assert.equal(changed.status, 200);
  assert.deepEqual(asRecord(await changed.json()), { id, state: 'provisioning', desiredGeneration: 3 });
  assert.equal(jobs(id), 'apply:1:superseded,apply:2:superseded,apply:3:-');

  // Operator break-glass reveal: staff, a fresh MFA login (step-up ID token), a reason and the field policy.
  const reveal = (field: string, body: unknown, step?: string, token = staff) => operator(`/instances/${id}/secrets/${field}/reveal`,
    body, token, step ? { 'x-spitzli-step-up': step } : {});
  const reason = { reason: 'support ticket 42' };
  assert.equal((await service(`/instances/${id}/secrets/breakglass/reveal`, reason)).status, 403, 'service token');
  for (const [label, step] of [
    ['no step-up', undefined],
    ['stale login', stepUp({ auth_time: now() - 700 })],
    ['no auth_time', stepUp({ auth_time: undefined })],
    ['no MFA', stepUp({ amr: ['pwd'] })],
    ['no amr', stepUp({ amr: undefined })],
    ['other subject', stepUp({}, 'someone-else')],
    ['other client', stepUp({ azp: accountClient })],
    ['no azp', stepUp({ azp: undefined })],
    ['access token', staff],
  ] as const) {
    const refused = await reveal('breakglass', reason, step);
    assert.equal(refused.status, 403, label);
    assert.equal(asRecord(await refused.json()).code, 'reauthenticate', label);
  }
  assert.equal(sql(`SELECT count(*) FROM instance_secret_events WHERE instance=${id} AND staff_subject IS NOT NULL`), '0');
  assert.equal((await reveal('breakglass', { reason: ' ' }, stepUp())).status, 400);
  assert.equal((await reveal('client_secret', reason, stepUp())).status, 403);
  const operatorReveal = await reveal('breakglass', reason, stepUp());
  assert.equal(operatorReveal.status, 200);
  assert.equal(asRecord(await operatorReveal.json()).value, second);
  const trailOf = async () => asRecord(await (await instancesOf(a.org, a.token, `/${id}/secret-events`)).json()).items as Record<string, unknown>[];
  const customerEvents = await trailOf();
  assert.deepEqual(customerEvents.map(event => [event.field, event.action, event.operator].map(String).join(':')), [
    'client_secret:write:false', 'breakglass:generate:false', 'breakglass:reveal:false', 'breakglass:regenerate:false',
    'breakglass:reveal:false', 'breakglass:reveal:false', 'client_secret:write:false', 'breakglass:reveal:true',
  ]);
  assert.equal(customerEvents.at(-1)?.reason, 'support ticket 42');

  // Operator views across organizations: filters, non-secret values, secret status and the event trail.
  const listed = async (query: string) => asRecord(await (await operator(`/instances${query}`)).json()).items as Record<string, unknown>[];
  assert.deepEqual((await listed('')).map(item => [item.id, item.organization, item.organizationName, item.state, item.bound]),
    [[id, a.org, 'acme', 'provisioning', true]]);
  assert.deepEqual(await listed('?state=ready'), []);
  assert.deepEqual(await listed('?offering=other'), []);
  assert.deepEqual(await listed(`?organization=${b.org}`), []);
  assert.equal((await listed(`?organization=${a.org}&offering=pachtify&state=provisioning`)).length, 1);
  assert.equal((await operator('/instances?organization=x')).status, 400);
  assert.equal((await operator('/instances', undefined, issuer.accountToken('instances-owner-a'))).status, 401);
  const detail = asRecord(await (await operator(`/instances/${id}`)).json());
  assert.deepEqual(detail.values, { tenant });
  assert.deepEqual((detail.secrets as Record<string, unknown>[]).map(item => item.field), ['breakglass', 'client_secret']);
  const trail = detail.events as Record<string, unknown>[];
  assert.equal(trail.length, customerEvents.length);
  assert.equal(trail.at(-1)?.staffSubject, staffSubject);
  for (const secret of [clientSecret, rotatedSecret, breakglass, second]) assert(!JSON.stringify(detail).includes(secret));
  assert.equal((await operator('/instances/999999')).status, 404);

  // Secret material never reaches jobs, events, audit or other durable rows.
  const durable = sql(`SELECT concat(
    (SELECT json_agg(j) FROM instance_jobs j), (SELECT json_agg(e) FROM instance_secret_events e),
    (SELECT json_agg(v) FROM instance_values v), (SELECT json_agg(r) FROM offering_revisions r),
    (SELECT json_agg(a) FROM organization_audit a), (SELECT json_agg(s) FROM saas_audit s),
    (SELECT json_agg(i) FROM instances i))`);
  const ciphertexts = sql(`SELECT string_agg(encode(ciphertext,'escape'),'|') FROM instance_secrets`);
  for (const secret of [clientSecret, rotatedSecret, breakglass, second]) {
    assert.equal(durable.includes(secret), false, 'plaintext in a durable row');
    assert.equal(ciphertexts.includes(secret), false, 'plaintext in ciphertext column');
  }
  assert.equal(sql(`SELECT count(*) FROM instance_secrets WHERE instance=${id} AND key_id='k1' AND octet_length(nonce)=12`), '2');

  // Instances keep their project and workspace: project and workspace transfers are refused.
  const workspace = sql(`SELECT workspace FROM projects WHERE id=${a.project}`);
  const otherWorkspace = sql(`SELECT workspace FROM projects WHERE id=${b.project}`);
  assert.equal(sql(`SELECT project_is_transferable(${a.project})`), 'f');
  assert.match(sqlError(`UPDATE projects SET workspace=${otherWorkspace} WHERE id=${a.project}`), /Instances keep their project/);
  assert.match(sqlError(`UPDATE workspace_ownership SET organization=${b.org} WHERE workspace=${workspace}`), /Instances keep their project/);

  // A chain forced inconsistent behind the triggers fails closed everywhere.
  const forced = (statement: string) => sql(`SET session_replication_role=replica; ${statement}`);
  forced(`UPDATE workspace_ownership SET organization=${b.org} WHERE workspace=${workspace}`);
  assert.equal((await instancesOf(a.org, a.token, `/${id}`)).status, 404, 'moved workspace');
  assert.deepEqual(asRecord(await (await instancesOf(a.org, a.token)).json()).items, []);
  assert.deepEqual(asRecord(await (await instancesOf(b.org, b.token)).json()).items, []);
  assert.equal((await post(a.org, a.token, `/${id}/secrets/breakglass/reveal`, {})).status, 404);
  // Operator views keep showing it, flagged; operator reveals stay refused.
  assert.equal(asRecord(await (await operator(`/instances/${id}`)).json()).bound, false);
  assert.deepEqual((await listed('')).map(item => [item.id, item.bound]), [[id, false]]);
  assert.equal((await reveal('breakglass', reason, stepUp())).status, 404);
  forced(`UPDATE workspace_ownership SET organization=${a.org} WHERE workspace=${workspace}`);
  assert.match(sqlError(`UPDATE instances SET organization=${b.org} WHERE id=${id}`), /belongs to another organization/);
  forced(`UPDATE instances SET organization=${b.org} WHERE id=${id}`);
  assert.equal((await instancesOf(b.org, b.token, `/${id}`)).status, 404, 'instance row moved to another organization');
  assert.equal((await instancesOf(a.org, a.token, `/${id}`)).status, 404);
  assert.equal(asRecord(await (await operator(`/instances/${id}`)).json()).bound, false);
  sql(`UPDATE instances SET organization=${a.org} WHERE id=${id}`);
  assert.equal((await instancesOf(a.org, a.token, `/${id}`)).status, 200, 'restored chain');
  assert.equal(asRecord(await (await operator(`/instances/${id}`)).json()).bound, true);

  // Console and operator panel in Chromium against this Core.
  sql(`UPDATE instances SET state='ready',observed_generation=desired_generation WHERE id=${id}`);
  await instancesBrowserEvidence({ issuer: issuer.origin, core: publicOrigin, ca, operatorOrigin: `http://${operatorAddress}`,
    staff, staffIdToken: stepUp({ auth_time: now() }), staffClient, org: a.org, customer: a.token, spec: { ...spec, lifecycle: { delete_grace: 7200 } }, sql });
  const offerings = asRecord(await (await operator('/offerings')).json()).offerings as Record<string, unknown>[];
  const revisions = offerings[0]?.revisions as Record<string, unknown>[];
  assert.deepEqual(revisions.map(item => item.deleteGraceSeconds), [43200, 7200]);

  // Database viewer: grants, tickets, sessions and the SaaS ban.
  const memberToken = (name: string) => issuer.accountToken(`instances-member-${name}`, true, {}, `instances-member-${name}@example.invalid`, home);
  await viewerEvidence({ publicOrigin, ca, operatorOrigin: `http://${operatorAddress}`, staff, staffSubject, issuerOrigin: issuer.origin,
    viewerToken, viewerOrigin: `http://${viewerAddress}`, viewsDomain: 'views.example.invalid', serviceToken, serviceOrigin: `http://${serviceAddress}`, saasOffering: offering, spec,
    values: { tenant, client_secret: clientSecret }, owner: a, other: b, stepUp: () => stepUp(),
    members: { admin: memberToken('admin'), deployer: memberToken('deployer'), reader: memberToken('reader'), adminPrincipal: memberIds.admin },
    sql, sqlError, holding, waitingOnLock,
    sqlSteps: statements => run([...psql, ...statements.flatMap(statement => ['-c', statement])], pgEnv) });

  // SaaS mode: the offering revision and the active SaaS plan must agree.
  const otherPin = createHash('sha256').update('another plan').digest('hex');
  sql(`INSERT INTO saas_plan_versions SELECT '${otherPin}',specification,artifact FROM saas_plan_versions WHERE pin='${pin}'`);
  const mismatch = await operator(`/offerings/${offering}/revisions`, { spec: { ...spec, deploy: { engine: 'compose', plan: otherPin } } });
  assert.equal(mismatch.status, 201);
  const mismatched = Number(asRecord(await mismatch.json()).revision);
  assert.equal((await operator(`/offerings/${offering}/revisions/${mismatched}/activate`, {})).status, 409);
  assert.equal((await service(`/offerings/${offering}/revisions/${mismatched}/activate`, {})).status, 403);
  // Without the instance keyring a SaaS-mode revision is not activated (the server passes keyring=false).
  assert.equal(sql(`WITH staff AS MATERIALIZED (SELECT set_config('cloud.config_staff_issuer','${issuer.origin}',false),
      set_config('cloud.config_staff_subject','${staffSubject}',false))
    SELECT operator_activate_offering_revision(${offering},1,'${'0'.repeat(31)}9',false) FROM staff`), '-2');
  assert.match(sqlError(`UPDATE saas_control SET active='${otherPin}'`), /pins another plan/);

  // A new onboarding with an active SaaS offering creates only the instance, no legacy installation job;
  // a taken slug falls back to an ID-derived one.
  const c = await onboard('instances-owner-c', 'gamma');
  assert.equal(sql(`SELECT state||':'||slug||':'||project FROM instances WHERE organization=${c.org}`), `provisioning:gamma:${c.project}`);
  assert.equal(sql(`SELECT count(*) FROM saas_installations WHERE organization=${c.org}`), '0');
  assert.equal(sql(`SELECT count(*) FROM instance_jobs j JOIN instances i ON i.id=j.instance WHERE i.organization=${c.org} AND j.kind='apply'`), '1');
  const delta = await post(a.org, a.token, '', { ...input, slug: 'delta', revision: 2 });
  assert.equal(delta.status, 201);
  const deltaId = String(asRecord(await delta.json()).id);
  assert.equal(asRecord(await (await operator(`/instances/${deltaId}`)).json()).deleteGraceSeconds, 7200);
  assert.equal((await post(a.org, a.token, `/${deltaId}`, { confirm: 'delta', deleteGraceSeconds: 0 }, 'DELETE')).status, 422);
  const deleteStart = now();
  const scheduled = await post(a.org, a.token, `/${deltaId}`, { confirm: 'delta' }, 'DELETE');
  assert.equal(scheduled.status, 202);
  const deleteEnd = now();
  const deltaDetail = asRecord(await (await instancesOf(a.org, a.token, `/${deltaId}`)).json());
  assert.equal(deltaDetail.deleteGraceSeconds, 7200);
  assert(Number(deltaDetail.deleteAfter) >= deleteStart + 7200 && Number(deltaDetail.deleteAfter) <= deleteEnd + 7201);
  assert.equal(sql(`SELECT delete_grace_seconds || ':' || extract(epoch FROM due_at)::bigint || ':' || request_id
    FROM instance_jobs WHERE instance=${deltaId} AND kind='delete'`), `7200:${Number(deltaDetail.deleteAfter)}:${scheduled.headers.get('x-request-id')}`);
  assert.equal((await post(a.org, a.token, `/${deltaId}/cancel-delete`, {})).status, 200);
  assert.equal(asRecord(await (await instancesOf(a.org, a.token, `/${deltaId}`)).json()).deleteAfter, undefined);
  assert.equal(sql(`SELECT delete_grace_seconds FROM instance_jobs WHERE instance=${deltaId} AND outcome='superseded' AND kind='delete'`), '7200');
  const d = await onboard('instances-owner-d', 'delta');
  assert.match(sql(`SELECT slug FROM instances WHERE organization=${d.org}`), /^i[0-9]+$/);
  assert.equal(sql(`SELECT count(*) FROM saas_installations WHERE organization=${d.org}`), '0');

  // Operator invitation: first sign-in joins as owner, "Einrichtung starten" orders the SaaS instance.
  await testCustomerOnboarding({ dir, server, issuer, publicOrigin, ca, staff, staffSubject, operatorEnv, homeClaim,
    operatorSettings: asRecord(JSON.parse(readFileSync(operatorConfig, 'utf8'))), other: { org: a.org, token: a.token },
    onboard, createInstance: (org, token, project, slug) => post(org, token, '', { ...input, project, slug, revision: 2 }),
    sql, launch, port, until, holding, waitingOnLock });

  // Deletion: owner or admin only, after a grace period the customer can cancel; no reveals meanwhile.
  assert.equal((await post(a.org, a.token, `/${id}`, { confirm: 'wrong' }, 'DELETE')).status, 400);
  const deleting = await post(a.org, a.token, `/${id}`, { confirm: 'acme-prod' }, 'DELETE');
  assert.equal(deleting.status, 202);
  assert.deepEqual(asRecord(await deleting.json()), { id, state: 'deleting', desiredGeneration: 4 });
  assert.equal(sql(`SELECT abs(extract(epoch FROM delete_after-now())-43200)<10 FROM instances WHERE id=${id}`), 't');
  assert.equal(sql(`SELECT j.delete_grace_seconds=43200 AND due_at=i.delete_after FROM instance_jobs j JOIN instances i ON i.id=j.instance
    WHERE j.instance=${id} AND j.kind='delete'`), 't');
  assert.equal(jobs(id), 'apply:1:superseded,apply:2:superseded,apply:3:superseded,delete:4:-');
  assert.equal((await post(a.org, a.token, `/${id}/secrets/breakglass/regenerate`, { expectedGeneration: 4 })).status, 409);
  assert.equal((await post(a.org, a.token, `/${id}/values`, { expectedGeneration: 4, values: { tenant } }, 'PATCH')).status, 409);
  sql(`UPDATE instance_secrets SET revealed_at=NULL WHERE instance=${id}`);
  assert.equal((await post(a.org, a.token, `/${id}/secrets/breakglass/reveal`, {})).status, 409, 'customer reveal while deleting');
  assert.equal((await reveal('breakglass', reason, stepUp())).status, 409, 'operator reveal while deleting');
  const adminMember = issuer.accountToken('instances-member-admin', true, {}, 'instances-member-admin@example.invalid', home);
  assert.equal((await post(a.org, adminMember, `/${id}/cancel-delete`, {})).status, 403);
  const cancelled = await post(a.org, a.token, `/${id}/cancel-delete`, {});
  assert.equal(cancelled.status, 200);
  assert.deepEqual(asRecord(await cancelled.json()), { id, state: 'reconciling', desiredGeneration: 5 });
  assert.equal(jobs(id), 'apply:1:superseded,apply:2:superseded,apply:3:superseded,delete:4:superseded,apply:5:-');
  assert.equal((await post(a.org, a.token, `/${id}/cancel-delete`, {})).status, 409, 'nothing to cancel');
  assert.equal((await post(a.org, a.token, `/${id}`, { confirm: 'acme-prod' }, 'DELETE')).status, 202);

  // Create revisions under the former limits, then schedule through the API with tighter limits.
  const formerConfig = resolve(dir, 'former-limits.yml');
  writeFileSync(formerConfig, JSON.stringify({ ...asRecord(JSON.parse(readFileSync(operatorConfig, 'utf8'))),
    instance_delete_grace_min_seconds: 0, instance_delete_grace_max_seconds: 604800 }));
  const formerAddress = `127.0.0.1:${await port()}`;
  await launch(logged([server, '--config', formerConfig, 'config-serve']), { ...operatorEnv,
    CLOUD_CONFIG_LISTEN: formerAddress, CLOUD_OPERATOR_REVEAL_DSN: operatorRevealDsn, SPITZLI_EVIDENCE_LOG: operatorLog });
  const former = operatorAt(formerAddress);
  await until('former limits', async () => (await former('/offerings')).ok);
  for (const [delete_grace, expected] of [[0, 7200], [604800, 172800]] as const) {
    const added = await former(`/offerings/${offering}/revisions`, { spec: { ...spec, lifecycle: { delete_grace } } });
    assert.equal(added.status, 201);
    const revision = Number(asRecord(await added.json()).revision);
    assert.equal((await former(`/offerings/${offering}/revisions/${revision}/activate`, {})).status, 200);
    const items = asRecord(await (await catalog(a.org, a.token)).json()).offerings as Record<string, unknown>[];
    assert.equal(items[0]?.deleteGraceSeconds, expected);
    const slug = `limits-${expected}`;
    const result = await post(a.org, a.token, '', { ...input, slug, revision });
    assert.equal(result.status, 201);
    const instance = String(asRecord(await result.json()).id);
    const detail = async () => asRecord(await (await instancesOf(a.org, a.token, `/${instance}`)).json());
    assert.equal((await detail()).deleteGraceSeconds, expected);
    assert.equal(asRecord(await (await operator(`/instances/${instance}`)).json()).deleteGraceSeconds, expected);
    assert.equal((await post(a.org, a.token, `/${instance}`, { confirm: slug }, 'DELETE')).status, 202);
    const scheduledDetail = await detail();
    assert.equal(scheduledDetail.deleteGraceSeconds, expected);
    assert(Math.abs(Number(scheduledDetail.deleteAfter) - now() - expected) < 10);
    // Simulate a job scheduled under the previous limits, then a pre-migration job.
    sql(`UPDATE instance_jobs SET delete_grace_seconds=${delete_grace} WHERE instance=${instance} AND kind='delete'`);
    assert.equal((await detail()).deleteGraceSeconds, delete_grace);
    assert.equal(asRecord(await (await operator(`/instances/${instance}`)).json()).deleteGraceSeconds, delete_grace);
    sql(`UPDATE instance_jobs SET delete_grace_seconds=NULL WHERE instance=${instance} AND kind='delete'`);
    const legacy = await detail();
    assert.equal(legacy.deleteAfter, scheduledDetail.deleteAfter);
    assert.equal(legacy.deleteGraceSeconds, undefined);
    assert.equal(asRecord(await (await operator(`/instances/${instance}`)).json()).deleteGraceSeconds, undefined);
  }

  // Archive stays blocked until every instance is deleted, also through the customer API.
  const rid = (n: number) => n.toString(16).padStart(32, '0');
  const archive = (n: number) => `SELECT status FROM operator_archive_onboarded_organization(${a.org},'${rid(n)}',
    'https://staff.example.invalid','staff-subject','zitadel','https://directory.example.invalid',NULL)`;
  assert.match(sqlError(archive(1)), /Organization still has instances/);
  const native = '9200000000000001';
  forced(`INSERT INTO organizations(id,slug,name) VALUES (${native},'native-instances','Native');
    INSERT INTO organization_memberships(organization,principal,role) VALUES (${native},${a.principal},'owner');
    INSERT INTO instances(id,organization,project,offering,revision,slug,state,address)
      VALUES (9200000000000002,${native},${a.project},${offering},1,'native-guard','ready','native-guard.apps.example.invalid');`);
  const archiveNative = () => fetch(`${publicOrigin}/v1/account/organizations/${native}`,
    { method: 'DELETE', tls: { ca }, headers: { authorization: `Bearer ${a.token}` } });
  assert.equal((await archiveNative()).status, 409, 'customer archive with a live instance');
  sql(`UPDATE instances SET state='deleted' WHERE id=9200000000000002`);
  assert.equal((await archiveNative()).status, 204);

  const resume = `/instances/${id}/resume`;
  const denied = await operator(resume, {});
  assert.equal(denied.status, 503);
  assert.match(asRecord(await denied.json()).error as string, /EXECUTE grant on operator_resume_instance_delete/);
  sql('GRANT EXECUTE ON FUNCTION operator_resume_instance_delete(bigint,text) TO sandbox_instances_config');
  assert.equal((await operator('/instances/999999/resume', {})).status, 404);
  assert.equal((await operator(resume, {})).status, 409, 'grace period');
  sql(`UPDATE instances SET delete_after=now(),progress='paused' WHERE id=${id};
    UPDATE instance_jobs SET failures=8,attempt=10,lease_until=now()+interval '1 minute'
      WHERE instance=${id} AND kind='delete' AND outcome IS NULL`);
  assert.equal((await operator(resume, {})).status, 409, 'active lease');
  sql(`UPDATE instance_jobs SET lease_until=NULL WHERE instance=${id} AND kind='delete'`);
  assert.equal((await service(resume, {})).status, 403);
  assert.equal((await operator(resume, {}, a.token)).status, 401);
  assert.match(sqlError(`SELECT operator_resume_instance_delete(${id},'${'0'.repeat(32)}')`), /named staff/);
  const resumed = await operator(resume, {});
  assert.equal(resumed.status, 202);
  assert.equal((await operator(resume, {})).status, 409, 'already requeued');
  assert.equal(sql(`SELECT count(*) FROM instance_delete_resumes r JOIN instance_jobs j ON j.id=r.job
    WHERE j.instance=${id} AND j.generation=6 AND j.kind='delete' AND j.outcome IS NULL
      AND j.failures=0 AND j.attempt=10 AND r.attempt=j.attempt AND j.due_at<=now()
      AND r.staff_subject='${staffSubject}' AND r.staff_issuer='${issuer.origin}'
      AND r.request_id='${resumed.headers.get('x-request-id')}'`), '1');

  sql(`UPDATE instances SET state='deleted' WHERE organization=${a.org}`); // The instance runner reports absence in milestone 2.
  assert.equal(sql(archive(3)), 'archived');
  assert.equal((await instancesOf(a.org, a.token)).status, 404);

  // SaaS mode has one owner per onboarding, decided once by one trigger function. An activation holds
  // saas_control FOR UPDATE, so an onboarding meanwhile waits and then sees the activated offering.
  assert.equal(sql(`SELECT string_agg(p.proname,',') FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE t.tgrelid='organization_onboardings'::regclass AND p.proname LIKE 'enqueue_saas%'`), 'enqueue_saas');
  sql(`UPDATE offerings SET active_revision=NULL WHERE id=${offering}`);
  const activation = holding([`SELECT set_config('cloud.config_staff_issuer','${issuer.origin}',true),
      set_config('cloud.config_staff_subject','${staffSubject}',true)`,
    `SELECT operator_activate_offering_revision(${offering},1,'${'0'.repeat(31)}e',true)`]);
  await activation.held;
  const onboarding = onboard('instances-owner-e', 'epsilon');
  await waitingOnLock('sandbox_api', 'onboarding waits for the activation');
  assert.equal(await activation.exited, 0);
  const e = await onboarding;
  assert.equal(sql(`SELECT state||':'||slug FROM instances WHERE organization=${e.org}`), 'provisioning:epsilon');
  assert.equal(sql(`SELECT count(*) FROM saas_installations WHERE organization=${e.org}`), '0');

  async function testAtomicSaasSwitch() {
    const candidate = async (slug: string) => {
      const response = await operator('/offerings', { slug, name: slug, visibility: 'catalog' });
      assert.equal(response.status, 201);
      const target = String(asRecord(await response.json()).id);
      assert.equal((await operator(`/offerings/${target}/revisions`, { spec })).status, 201);
      assert.equal((await operator(`/offerings/${target}/revisions/1/activate`, {})).status, 200);
      return target;
    };
    const next = await candidate('next');
    const before = Number(sql(`SELECT version FROM offerings WHERE id=${offering}`));
    const switching = holding([`SELECT set_config('cloud.config_staff_issuer','${issuer.origin}',true),
        set_config('cloud.config_staff_subject','${staffSubject}',true)`,
      `SELECT operator_edit_offering(${next},2,NULL,NULL,true,true,md5('switch'))`]);
    await switching.held;
    const waiting = onboard('instances-owner-f', 'zeta');
    await waitingOnLock('sandbox_api', 'onboarding waits for atomic replacement');
    assert.equal(await switching.exited, 0);
    const f = await waiting;
    assert.equal(sql(`SELECT count(*) FROM saas_installations WHERE organization=${f.org}`), '0');
    assert.equal(sql(`SELECT x.offering FROM instances x JOIN organization_onboardings r ON r.setup_instance=x.id
      WHERE r.organization=${f.org}`), next);
    assert.equal(sql(`SELECT state||':'||slug FROM instances WHERE organization=${e.org}`), 'provisioning:epsilon');
    assert.equal(sql(`SELECT version FROM offerings WHERE id=${offering}`), String(before + 1));
    assert.equal(sql(`SELECT string_agg(offering||':'||(changes->'saasMode'->>'new'),',' ORDER BY offering)
      FROM offering_events WHERE action='edit' AND request_id=md5('switch') AND staff_subject='${staffSubject}'`),
    `${offering}:false,${next}:true`);

    // Each distinct target still has its expected version. Both serialized switches commit.
    const targets = [await candidate('second'), await candidate('third')];
    const competing = await Promise.all(targets.map(id => editMode(2, true, `/offerings/${id}`)));
    for (const response of competing) {
      assert.equal(response.status, 200);
      assert.equal(sql(`SELECT count(*) FROM offering_events WHERE action='edit'
        AND request_id='${response.headers.get('x-request-id')}'`), '2');
    }
    assert(targets.includes(sql('SELECT id FROM offerings WHERE saas_mode')));
    assert.equal(sql(`SELECT string_agg(version::text,',' ORDER BY version) FROM offerings WHERE id IN (${targets.join(',')})`), '3,4');
  }
  await testAtomicSaasSwitch();

  // No plaintext secret in API or Operator API output.
  const output = readFileSync(apiLog, 'utf8') + readFileSync(operatorLog, 'utf8');
  assert.match(output, /operator instance secret reveal/);
  assert(output.split('\n').some(line => line.includes('offering revision activation') && line.includes(staffSubject)),
    'activation log names the staff subject');
  for (const secret of [clientSecret, rotatedSecret, breakglass, second, onboardingSecret, serviceToken, runnerToken, viewerToken]) {
    assert.equal(output.includes(secret), false, 'plaintext in server logs');
  }
  await runner.stop(true);
}
