import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { asRecord } from '../tests/client';
import { accountAudience, accountClient, type startIssuer } from '../tests/issuer';
import { instancesBrowserEvidence } from './instances-browser';

type Settings = Record<string, string>;
type Context = {
  dir: string;
  server: string;
  base: Settings;
  adminDsn: string;
  publicOrigin: string;
  ca: string;
  issuer: ReturnType<typeof startIssuer>;
  ready(this: void): Promise<void>;
  run(this: void, command: string[], settings?: Settings): string;
  launch(this: void, command: string[], settings: Settings): Promise<unknown>;
  port(this: void): Promise<number>;
  until(this: void, label: string, predicate: () => boolean | Promise<boolean>): Promise<void>;
};

// Offerings and instances (ADR 0009): operator catalog, tenant isolation,
// generations and jobs, write-only secrets, reveal policy and archive guard.
export async function testInstances(ctx: Context) {
  const { dir, server, base, adminDsn, publicOrigin, ca, issuer, run, launch, port, until } = ctx;
  const sql = (statement: string) => run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', statement]);
  const sqlFails = (statement: string) => Bun.spawnSync(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', statement],
    { stderr: 'pipe' });

  const portalAudience = 'sandbox-instances-portal', portalClient = 'sandbox-instances-portal-client';
  const staffAudience = 'sandbox-instances-staff', staffClient = 'sandbox-instances-staff-client', staffSubject = 'staff-instances';
  const homeClaim = 'urn:zitadel:iam:user:resourceowner:id';
  const onboardingSecret = randomBytes(32).toString('hex');
  const runnerToken = randomBytes(32).toString('hex');
  writeFileSync(resolve(dir, 'onboarding.secret'), onboardingSecret, { mode: 0o600 });
  writeFileSync(resolve(dir, 'runner.secret'), runnerToken, { mode: 0o600 });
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
    organization_onboarding_identity: { audience: portalAudience, client_id: portalClient, userinfo_url: `${issuer.origin}/userinfo` },
    organization_onboarding_token_file: 'onboarding.secret',
    accounts: { audience: accountAudience, client_id: accountClient, userinfo_url: `${issuer.origin}/userinfo` },
    instance_secrets: { active: 'k1', keys: { k1: 'instance-k1.key' } },
  };
  const apiConfig = resolve(dir, 'instances.yml');
  const operatorConfig = resolve(dir, 'instances-operator.yml');
  writeFileSync(apiConfig, JSON.stringify(settings));
  writeFileSync(operatorConfig, JSON.stringify({ ...settings, operator_identity: {
    issuer: issuer.origin, audience: staffAudience, client_id: staffClient, subjects: [staffSubject],
    userinfo_url: `${issuer.origin}/userinfo`, required_userinfo_claim: { name: homeClaim, value: 'staff' } } }));
  await launch([server, '--config', apiConfig, 'api'], { ...base, CLOUD_GRPC_DISABLED: '1' });
  await ctx.ready();

  const configDsn = new URL(adminDsn);
  configDsn.username = 'sandbox_instances_config';
  configDsn.password = randomBytes(24).toString('hex');
  sql(`CREATE ROLE sandbox_instances_config LOGIN PASSWORD '${configDsn.password}';
    GRANT USAGE ON SCHEMA public TO sandbox_instances_config;
    GRANT SELECT ON cloud_schema,installation_config TO sandbox_instances_config;
    GRANT EXECUTE ON FUNCTION read_saas_control(),change_saas_control(bigint,text,text,jsonb,bytea,text),
      save_installation_config(bigint,jsonb,jsonb,text,text,text[]),bound_file_destinations(),
      operator_list_offerings(),operator_create_offering(text,text,text,boolean,text),
      operator_add_offering_revision(bigint,jsonb,text),operator_activate_offering_revision(bigint,integer,text),
      operator_reveal_instance_secret(bigint,text,text,text),operator_list_instances(text,text,bigint,bigint),
      operator_read_instance(bigint) TO sandbox_instances_config;`);
  const operatorAddress = `127.0.0.1:${await port()}`;
  const operatorEnv = { CLOUD_CONFIG_DSN: configDsn.href, CLOUD_CONFIG_LISTEN: operatorAddress };
  run([server, '--config', apiConfig, 'config-import'], operatorEnv);
  await launch([server, '--config', operatorConfig, 'config-serve'], operatorEnv);
  const staff = issuer.userInfoToken(staffSubject, staffAudience, { azp: staffClient },
    { email_verified: true, [homeClaim]: 'staff' });
  const operator = (path: string, body?: unknown, token = staff) => fetch(`http://${operatorAddress}/v1/operator${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  await until('operator API', async () => (await operator('/offerings')).ok);

  const onboard = async (subject: string, slug: string) => {
    const portal = issuer.userInfoToken(subject, portalAudience, { azp: portalClient, client_id: portalClient },
      { email_verified: true, email: `${subject}@example.invalid` });
    const response = await fetch(`${publicOrigin}/internal/v1/organization-onboarding`, {
      method: 'POST', tls: { ca }, headers: { authorization: `Bearer ${portal}`, 'content-type': 'application/json',
        'x-spitzli-onboarding-token': onboardingSecret },
      body: JSON.stringify({ operationKey: `instances-${slug}-0001`, name: slug, slug, workspace: 'Main', project: 'Main' }),
    });
    assert.equal(response.status, 200, `onboarding ${slug}`);
    const receipt = asRecord(await response.json());
    return { org: String(receipt.organization), project: String(receipt.project),
      token: issuer.accountToken(subject, true, {}, `${subject}@example.invalid`) };
  };
  const a = await onboard('instances-owner-a', 'acme');
  const b = await onboard('instances-owner-b', 'beta');
  assert.equal(sql('SELECT count(*) FROM instances'), '0', 'no SaaS offering yet');

  // Operator catalog: offering, revision pinned to the staged SaaS plan, approval.
  const pin = String(asRecord(await (await fetch(`http://${operatorAddress}/v1/operator/saas`,
    { headers: { authorization: `Bearer ${staff}` } })).json()).active);
  const spec = {
    schema: 1,
    fields: [
      { id: 'tenant', type: 'uuid', edit: ['org_admin', 'operator'], target: 'env.ENTRA_TENANT_ID' },
      { id: 'client_secret', type: 'text', secret: true, edit: ['org_admin', 'operator_with_reason'],
        reveal: 'none', target: 'env.ENTRA_CLIENT_SECRET' },
    ],
    generated: [{ id: 'breakglass', kind: 'password(18)', reveal: 'org_admin_once', operator: 'reveal_with_reason',
      deliver: 'bcrypt(12) -> env.BREAKGLASS_PASSWORD_HASH' }],
    derived: [{ target: 'env.ENTRA_REDIRECT_URI', value: 'https://{host}/api/auth/callback' }],
    deploy: { engine: 'compose', plan: pin },
    target: { runner: 'eu', vm_profile: 'cx22', address_domain: 'apps.example.invalid' },
    tools: [{ id: 'database-viewer', theme: 'default' }],
  };
  assert.equal((await operator('/offerings', { slug: 'pachtify', name: 'Pachtify', visibility: 'catalog' },
    issuer.accountToken('instances-owner-a'))).status, 401);
  const created = await operator('/offerings', { slug: 'pachtify', name: 'Pachtify', visibility: 'catalog', saasMode: true });
  assert.equal(created.status, 201);
  const offering = String(asRecord(await created.json()).id);
  assert.equal((await operator('/offerings', { slug: 'other', name: 'Other', visibility: 'catalog', saasMode: true })).status, 409);
  for (const bad of [{ ...spec, script: 'x' }, { ...spec, deploy: { engine: 'helm', plan: pin } },
    { ...spec, target: { ...spec.target, runner: 'unknown' } },
    { ...spec, derived: [{ target: 'env.X', value: '{field:client_secret}' }] }]) {
    assert.equal((await operator(`/offerings/${offering}/revisions`, { spec: bad })).status, 400);
  }
  const revision = await operator(`/offerings/${offering}/revisions`, { spec });
  assert.equal(revision.status, 201);
  assert.equal(asRecord(await revision.json()).revision, 1);
  const instancesOf = (org: string, token: string, path = '', init: RequestInit = {}) =>
    fetch(`${publicOrigin}/v1/account/organizations/${org}/instances${path}`, { ...init, tls: { ca },
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  const post = (org: string, token: string, path: string, body: unknown, method = 'POST') =>
    instancesOf(org, token, path, { method, body: JSON.stringify(body) });
  const tenant = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
  const clientSecret = `client-${randomBytes(12).toString('hex')}`;
  const input = { project: a.project, offering: 'pachtify', slug: 'acme-prod',
    values: { tenant, client_secret: clientSecret } };
  assert.equal((await post(a.org, a.token, '', input)).status, 400, 'unapproved revision is invisible');
  assert.equal((await operator(`/offerings/${offering}/revisions/1/activate`, {})).status, 200);
  assert(sqlFails(`UPDATE offering_revisions SET spec=spec||'{"x":1}' WHERE offering=${offering}`).exitCode !== 0);

  // Customer catalog: active approved catalog revisions for members, without plan or derived templates.
  const catalog = (org: string, token: string) => fetch(`${publicOrigin}/v1/account/organizations/${org}/offerings`,
    { tls: { ca }, headers: { authorization: `Bearer ${token}` } });
  const offered = asRecord(await (await catalog(a.org, a.token)).json()).offerings as Record<string, unknown>[];
  assert.deepEqual(offered.map(item => [item.slug, item.name, item.revision]), [['pachtify', 'Pachtify', 1]]);
  assert.deepEqual(Object.keys(asRecord(offered[0]?.spec)).sort(), ['branding', 'fields', 'generated', 'schema', 'target', 'tools']);
  assert.equal((await catalog(a.org, b.token)).status, 404);

  // Tenant isolation on create: the organization comes from the session and project, never the body.
  assert.equal((await post(a.org, a.token, '', { ...input, organization: b.org })).status, 422);
  assert.equal((await post(b.org, a.token, '', input)).status, 404);
  assert.equal((await post(a.org, a.token, '', { ...input, project: b.project })).status, 403);
  assert.equal((await post(a.org, a.token, '', { ...input, slug: 'admin' })).status, 409);
  assert.equal((await post(a.org, a.token, '', { ...input, values: { tenant: 'nope' } })).status, 400);
  assert.equal((await post(a.org, a.token, '', { ...input, values: { breakglass: 'chosen' } })).status, 400);
  const createdInstance = await post(a.org, a.token, '', input);
  assert.equal(createdInstance.status, 201);
  const instance = asRecord(await createdInstance.json());
  const id = String(instance.id);
  assert.equal(instance.organization, a.org);
  assert.equal(instance.state, 'provisioning');
  assert.equal(instance.desiredGeneration, 1);
  assert.equal(instance.address, 'acme-prod.apps.example.invalid');
  assert.deepEqual(instance.values, { tenant });
  assert.equal(JSON.stringify(instance.secrets).includes(clientSecret), false);
  assert.equal((await post(a.org, a.token, '', input)).status, 409, 'slug is unique');
  assert.equal(sql(`SELECT organization FROM instances WHERE id=${id}`), a.org);
  assert.equal(sql(`SELECT string_agg(kind||':'||generation||':'||coalesce(outcome,'-'),',' ORDER BY id) FROM instance_jobs WHERE instance=${id}`),
    'apply:1:-');

  // Cross-organization reads and writes are invisible.
  const list = asRecord(await (await instancesOf(a.org, a.token)).json());
  assert.deepEqual((list.items as unknown[]).map(item => asRecord(item).id), [id]);
  assert.equal((await instancesOf(a.org, b.token)).status, 404);
  assert.deepEqual(asRecord(await (await instancesOf(b.org, b.token)).json()).items, []);
  for (const [org, path, method, body] of [
    [a.org, `/${id}`, 'GET', undefined],
    [b.org, `/${id}`, 'GET', undefined],
    [a.org, `/${id}/values`, 'PATCH', { expectedGeneration: 1, values: { tenant } }],
    [a.org, `/${id}/secrets/breakglass/reveal`, 'POST', undefined],
    [a.org, `/${id}/secrets/breakglass/regenerate`, 'POST', { expectedGeneration: 1 }],
    [a.org, `/${id}/secret-events`, 'GET', undefined],
    [a.org, `/${id}`, 'DELETE', { confirm: 'acme-prod' }],
  ] as const) {
    const response = await instancesOf(org, b.token, path, { method, body: body && JSON.stringify(body) });
    assert.equal(response.status, 404, `cross-organization ${method} ${path}`);
  }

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
  assert.equal(asRecord(await regenerated.json()).desiredGeneration, 2);
  const second = String(asRecord(await (await post(a.org, a.token, `/${id}/secrets/breakglass/reveal`, {})).json()).value);
  assert.match(second, /^[A-Za-z0-9]{18}$/);
  assert.notEqual(second, breakglass);

  // Values: typed, write-only secrets, generation bump and a superseding apply job.
  const rotatedSecret = `client-${randomBytes(12).toString('hex')}`;
  assert.equal((await post(a.org, a.token, `/${id}/values`, { expectedGeneration: 2, values: { tenant: 5 } }, 'PATCH')).status, 400);
  assert.equal((await post(a.org, a.token, `/${id}/values`, { expectedGeneration: 1, values: { tenant } }, 'PATCH')).status, 412);
  const changed = await post(a.org, a.token, `/${id}/values`,
    { expectedGeneration: 2, values: { client_secret: rotatedSecret } }, 'PATCH');
  assert.equal(changed.status, 200);
  assert.equal(asRecord(await changed.json()).desiredGeneration, 3);
  assert.equal(sql(`SELECT string_agg(kind||':'||generation||':'||coalesce(outcome,'-'),',' ORDER BY id) FROM instance_jobs WHERE instance=${id}`),
    'apply:1:superseded,apply:2:superseded,apply:3:-');

  // Operator break-glass reveal needs staff, a reason and the field policy; the customer sees it.
  const reveal = (field: string, body: unknown) => operator(`/instances/${id}/secrets/${field}/reveal`, body);
  assert.equal((await reveal('breakglass', { reason: ' ' })).status, 400);
  assert.equal((await reveal('client_secret', { reason: 'support ticket 42' })).status, 403);
  const operatorReveal = await reveal('breakglass', { reason: 'support ticket 42' });
  assert.equal(operatorReveal.status, 200);
  assert.equal(asRecord(await operatorReveal.json()).value, second);
  const events = asRecord(await (await instancesOf(a.org, a.token, `/${id}/secret-events`)).json()).items as Record<string, unknown>[];
  assert.deepEqual(events.map(event => [event.field, event.action, event.operator].map(String).join(':')), [
    'client_secret:write:false', 'breakglass:generate:false', 'breakglass:reveal:false', 'breakglass:regenerate:false',
    'breakglass:reveal:false', 'client_secret:write:false', 'breakglass:reveal:true',
  ]);
  assert.equal(events.at(-1)?.reason, 'support ticket 42');

  // Operator views across organizations: filters, non-secret values, secret status and the event trail.
  const listed = async (query: string) => asRecord(await (await operator(`/instances${query}`)).json()).items as Record<string, unknown>[];
  assert.deepEqual((await listed('')).map(item => [item.id, item.organization, item.organizationName, item.state]),
    [[id, a.org, 'acme', 'provisioning']]);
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
  assert.equal(trail.length, events.length);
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
  assert.equal(sql(`SELECT string_agg(has_table_privilege('spitzli_api',t,'SELECT')::text,',') FROM unnest(ARRAY[
    'instances','instance_values','instance_secrets','instance_secret_events','instance_jobs','offerings']) t`),
    'false,false,false,false,false,false');
  for (const fn of ['operator_reveal_instance_secret(bigint,text,text,text)', 'operator_list_instances(text,text,bigint,bigint)',
    'operator_read_instance(bigint)']) {
    assert.equal(sql(`SELECT has_function_privilege('spitzli_api','${fn}','EXECUTE')`), 'f', fn);
  }

  // Console and operator panel in Chromium against this Core.
  sql(`UPDATE instances SET state='ready',observed_generation=desired_generation WHERE id=${id}`);
  await instancesBrowserEvidence({ issuer: issuer.origin, core: publicOrigin, ca, operatorOrigin: `http://${operatorAddress}`,
    staff, staffClient, org: a.org, customer: a.token, spec, sql });

  // SaaS mode: a new onboarding with an active SaaS offering creates a provisioning instance
  // next to the unchanged saas_installations record.
  const c = await onboard('instances-owner-c', 'gamma');
  assert.equal(sql(`SELECT state||':'||slug||':'||project FROM instances WHERE organization=${c.org}`), `provisioning:gamma:${c.project}`);
  assert.equal(sql(`SELECT count(*) FROM saas_installations WHERE organization=${c.org}`), '1');
  assert.equal(sql(`SELECT count(*) FROM instance_jobs j JOIN instances i ON i.id=j.instance WHERE i.organization=${c.org} AND j.kind='apply'`), '1');

  // Archive stays blocked until every instance is deleted.
  const rid = (n: number) => n.toString(16).padStart(32, '0');
  const archive = (n: number) => `SELECT status FROM operator_archive_onboarded_organization(${a.org},'${rid(n)}',
    'https://staff.example.invalid','staff-subject','zitadel','https://directory.example.invalid',NULL)`;
  assert.match(new TextDecoder().decode(sqlFails(archive(1)).stderr), /Organization still has instances/);
  assert.equal((await instancesOf(a.org, a.token, `/${id}`, { method: 'DELETE', body: JSON.stringify({ confirm: 'wrong' }) })).status, 400);
  const deleting = await instancesOf(a.org, a.token, `/${id}`, { method: 'DELETE', body: JSON.stringify({ confirm: 'acme-prod' }) });
  assert.equal(deleting.status, 202);
  assert.equal(asRecord(await deleting.json()).state, 'deleting');
  assert.equal(sql(`SELECT string_agg(kind||':'||generation||':'||coalesce(outcome,'-'),',' ORDER BY id) FROM instance_jobs WHERE instance=${id}`),
    'apply:1:superseded,apply:2:superseded,apply:3:superseded,delete:4:-');
  assert.equal((await post(a.org, a.token, `/${id}/values`, { expectedGeneration: 4, values: { tenant } }, 'PATCH')).status, 409);
  assert.match(new TextDecoder().decode(sqlFails(archive(2)).stderr), /Organization still has instances/);
  sql(`UPDATE instances SET state='deleted' WHERE organization=${a.org}`); // The instance runner reports absence in milestone 2.
  assert.equal(sql(archive(3)), 'archived');
  assert.equal((await instancesOf(a.org, a.token)).status, 404);
  await runner.stop(true);
}
