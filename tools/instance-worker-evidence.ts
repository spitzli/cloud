import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { Subprocess } from 'bun';
import { resolve } from 'node:path';
import { asRecord } from '../tests/client';
import { accountAudience, accountClient, type startIssuer } from '../tests/issuer';

type Settings = Record<string, string>;
type Context = {
  dir: string;
  server: string;
  env: Record<string, string | undefined>;
  base: Settings;
  adminDsn: string;
  revealDsn: string;
  publicOrigin: string;
  ca: string;
  issuer: ReturnType<typeof startIssuer>;
  ready(this: void): Promise<void>;
  run(this: void, command: string[], settings?: Settings): string;
  launch(this: void, command: string[], settings: Settings): Promise<unknown>;
};
type Call = { method: string; path: string; headers: Headers; body: Record<string, unknown> };

// Instance runner protocol v2 (ADR 0009) against a fake loopback runner:
// delivery, one-time values, generations, progress, failures and deletion.
export async function testInstanceWorker(ctx: Context) {
  const { dir, server, env, base, adminDsn, revealDsn, publicOrigin, ca, issuer, run, launch } = ctx;
  const sql = (statement: string) => run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', statement]);
  const sqlFails = (statement: string) => Bun.spawnSync(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', statement],
    { stderr: 'pipe' });

  const portalAudience = 'sandbox-worker-portal', portalClient = 'sandbox-worker-portal-client';
  const onboardingSecret = randomBytes(32).toString('hex');
  const runnerToken = randomBytes(32).toString('hex');
  writeFileSync(resolve(dir, 'onboarding.secret'), onboardingSecret, { mode: 0o600 });
  writeFileSync(resolve(dir, 'runner.secret'), runnerToken, { mode: 0o600 });
  writeFileSync(resolve(dir, 'instance-k1.key'), randomBytes(32), { mode: 0o600 });
  writeFileSync(resolve(dir, 'instance-k2.key'), randomBytes(32), { mode: 0o600 });
  const bundle = 'services: {app: {image: example.invalid/app:1}}';
  writeFileSync(resolve(dir, 'compose.yml'), bundle);

  // Fake runner: each request takes the next scripted answer; assertion failures are collected.
  const calls: Call[] = [];
  const script: ((call: Call) => Response | Promise<Response>)[] = [];
  const failures: unknown[] = [];
  const runner = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const call = { method: request.method, path: new URL(request.url).pathname, headers: request.headers,
      body: asRecord(await request.json()) };
    calls.push(call);
    try {
      const next = script.shift();
      return next ? await next(call) : new Response(null, { status: 503 });
    } catch (error) {
      failures.push(error);
      return new Response(null, { status: 500 });
    }
  } });
  runner.unref();
  const reply = (status: number, headers: Record<string, string> = {}, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
  const values = (call: Call, token = String(call.body.values_token), job = String(call.body.job)) =>
    fetch(`${new URL(String(call.body.values_url)).origin}/v2/jobs/${job}/values`,
      { headers: { authorization: `Bearer ${token}` } });
  const artifact = (call: Call, token = String(call.body.values_token), job = String(call.body.job)) =>
    fetch(`${new URL(String(call.body.values_url)).origin}/v2/jobs/${job}/artifact`,
      { headers: { authorization: `Bearer ${token}` } });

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
  const config = resolve(dir, 'instance-worker.yml');
  writeFileSync(config, JSON.stringify(settings));
  const apiEnv = { ...base, CLOUD_GRPC_DISABLED: '1', CLOUD_REVEAL_DSN: revealDsn };
  let api = await launch([server, '--config', config, 'api'], apiEnv) as Subprocess;
  await ctx.ready();

  const logs: string[] = [];
  const work = async () => {
    const child = Bun.spawn([server, '--config', config, 'instances-worker', '--once'],
      { env: { ...env, ...base }, stdout: 'pipe', stderr: 'pipe' });
    const [out, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    logs.push(out, err);
    assert.equal(status, 0, 'instances-worker exited with an error');
    assert.deepEqual(failures, [], 'fake runner assertions');
    assert.equal(script.length, 0, 'every scripted runner answer was used');
  };

  // Catalog via SQL; the operator API is covered by just test-instances.
  const plan = asRecord(JSON.parse(run([server, '--config', config, 'saas-plan'])));
  const pin = String(plan.pin);
  const rid = (n: number) => n.toString(16).padStart(32, '0');
  const spec = {
    schema: 1,
    fields: [
      { id: 'tenant', type: 'uuid', secret: false, edit: ['org_admin'], target: 'env.ENTRA_TENANT_ID' },
      { id: 'client_secret', type: 'text', secret: true, edit: ['org_admin'], target: 'env.ENTRA_CLIENT_SECRET' },
    ],
    generated: [{ id: 'breakglass', kind: 'password(18)', reveal: 'org_admin_once',
      deliver: 'bcrypt(12) -> env.BREAKGLASS_PASSWORD_HASH' }],
    derived: [{ target: 'env.ENTRA_REDIRECT_URI', value: 'https://{host}/api/auth/callback' }],
    deploy: { engine: 'compose', plan: pin },
    target: { runner: 'eu', vm_profile: 'cx22', address_domain: 'apps.example.invalid' },
    tools: [{ id: 'status-page' }],
  };
  const offering = '7000000000000001';
  sql(`INSERT INTO saas_plan_versions VALUES ('${pin}','${JSON.stringify(plan.plan)}'::jsonb,convert_to('${bundle}','UTF8'));
    INSERT INTO offerings(id,slug,name,visibility,request_id) VALUES (${offering},'pachtify','Pachtify','catalog','${rid(1)}');
    INSERT INTO offering_revisions(offering,revision,schema_version,spec,plan,request_id,approved_at,approval_request_id,
        approved_by_issuer,approved_by_subject)
      VALUES (${offering},1,1,'${JSON.stringify(spec)}'::jsonb,'${pin}','${rid(1)}',now(),'${rid(1)}',
        'https://staff.example.invalid','staff-subject');
    UPDATE offerings SET active_revision=1 WHERE id=${offering};`);

  const onboard = async (subject: string, slug: string) => {
    const portal = issuer.userInfoToken(subject, portalAudience, { azp: portalClient, client_id: portalClient },
      { email_verified: true, email: `${subject}@example.invalid` });
    const response = await fetch(`${publicOrigin}/internal/v1/organization-onboarding`, {
      method: 'POST', tls: { ca }, headers: { authorization: `Bearer ${portal}`, 'content-type': 'application/json',
        'x-spitzli-onboarding-token': onboardingSecret },
      body: JSON.stringify({ operationKey: `worker-${slug}-0001`, name: slug, slug, workspace: 'Main', project: 'Main' }),
    });
    assert.equal(response.status, 200, `onboarding ${slug}`);
    const receipt = asRecord(await response.json());
    return { org: String(receipt.organization), project: String(receipt.project),
      token: issuer.accountToken(subject, true, {}, `${subject}@example.invalid`) };
  };
  const instances = (org: string, token: string, path = '', method = 'GET', body?: unknown) =>
    fetch(`${publicOrigin}/v1/account/organizations/${org}/instances${path}`, { method, tls: { ca },
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
  const state = (id: string) => sql(`SELECT state||':'||observed_generation||':'||coalesce(progress,'-') FROM instances WHERE id=${id}`);
  const jobs = (id: string) => sql(`SELECT string_agg(kind||':'||generation||':'||coalesce(outcome,'-')||':'||failures,','
    ORDER BY id) FROM instance_jobs WHERE instance=${id}`);
  const nudge = (id: string) => sql(`UPDATE instance_jobs SET due_at=now(),
    lease_until=CASE WHEN lease_until IS NULL THEN NULL ELSE now()-interval '1 second' END
    WHERE instance=${id} AND outcome IS NULL`);

  const a = await onboard('worker-owner-a', 'acme');
  const tenant = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
  const clientSecret = `client-${randomBytes(12).toString('hex')}`;
  const created = await instances(a.org, a.token, '', 'POST',
    { project: a.project, offering: 'pachtify', slug: 'acme-prod', revision: 1, values: { tenant, client_secret: clientSecret } });
  assert.equal(created.status, 201);
  const x = String(asRecord(await created.json()).id);
  // Switch the existing offering through the same gate as the operator API.
  assert.equal(sql(`UPDATE saas_control SET managed=true,active='${pin}';
    SET cloud.config_staff_issuer='https://staff.example.invalid';
    SET cloud.config_staff_subject='staff-subject';
    SELECT operator_edit_offering(${offering},1,NULL,NULL,true,true,'${rid(2)}')`), '2');
  const b = await onboard('worker-owner-b', 'beta');
  const saas = sql(`SELECT id FROM instances WHERE organization=${b.org}`);
  const saasJob = sql(`SELECT id FROM instance_jobs WHERE instance=${saas}`);
  sql(`UPDATE instance_jobs SET due_at=now()+interval '1 hour' WHERE instance=${saas}`);

  // Apply generation 1: descriptor only, values once through the token, the
  // artifact with the same token without consuming it, 202 progress keeps the lease.
  let delivered: Record<string, unknown> = {};
  script.push(async call => {
    const before = await artifact(call);
    assert.equal(before.status, 200, 'artifact before the values');
    assert.equal(before.headers.get('cache-control'), 'no-store');
    assert.equal(before.headers.get('content-type'), 'application/octet-stream');
    const bytes = Buffer.from(await before.arrayBuffer());
    assert.equal(createHash('sha256').update(bytes).digest('hex'), call.body.deploy && asRecord(call.body.deploy).sha256);
    assert.equal(bytes.toString('utf8'), bundle);
    const first = await values(call);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    delivered = asRecord(asRecord(await first.json()).values);
    assert.equal((await values(call)).status, 410, 'second fetch');
    assert.equal((await values(call, String(call.body.values_token), saasJob)).status, 404, 'token of another job');
    assert.equal((await values(call, randomBytes(32).toString('hex'))).status, 404, 'unknown token');
    assert.equal((await values(call, 'not-a-token')).status, 401);
    assert.equal((await artifact(call)).status, 200, 'artifact after the values');
    assert.equal((await artifact(call, String(call.body.values_token), saasJob)).status, 404, 'artifact of another job');
    assert.equal((await artifact(call, randomBytes(32).toString('hex'))).status, 404, 'artifact with an unknown token');
    assert.equal((await artifact(call, 'not-a-token')).status, 401);
    return reply(202, { 'content-type': 'application/json' }, { progress: 'server' });
  });
  await work();
  const [put] = calls;
  assert(put);
  assert.equal(put.method, 'PUT');
  assert.equal(put.path, `/v2/instances/${x}`);
  assert.equal(put.headers.get('idempotency-key'), `${x}-1`);
  assert.equal(put.headers.get('authorization'), `Bearer ${runnerToken}`);
  assert.match(put.headers.get('x-request-id') ?? '', /^[0-9a-f]{32}$/);
  assert.deepEqual({ ...put.body, values_url: undefined, values_token: undefined, job: undefined }, {
    instance: x, organization: a.org, offering: 'pachtify', revision: 1, generation: 1, slug: 'acme-prod',
    host: 'acme-prod.apps.example.invalid', tools: [{ id: 'status-page', theme: null }],
    deploy: { engine: 'compose', plan: pin, sha256: settings.saas.sha256 },
    target: { vm_profile: 'cx22', address_domain: 'apps.example.invalid' },
    // No database-viewer tunnels: the revision has no viewer tool (ADR 0010).
    viewer: false,
    values_url: undefined, values_token: undefined, job: undefined,
  });
  assert.equal(put.body.job, sql(`SELECT id FROM instance_jobs WHERE instance=${x}`));
  assert.match(String(put.body.values_token), /^[0-9a-f]{64}$/);
  assert.equal(delivered.ENTRA_TENANT_ID, tenant);
  assert.equal(delivered.ENTRA_CLIENT_SECRET, clientSecret);
  assert.equal(delivered.ENTRA_REDIRECT_URI, 'https://acme-prod.apps.example.invalid/api/auth/callback');
  const breakglassHash = String(delivered.BREAKGLASS_PASSWORD_HASH);
  assert.match(breakglassHash, /^\$2[aby]\$12\$/);
  for (const value of [clientSecret, breakglassHash]) assert.equal(JSON.stringify(put.body).includes(value), false);
  assert.equal(state(x), 'provisioning:0:server');
  assert.equal(jobs(x), 'apply:1:-:0');
  assert.equal(sql(`SELECT attempt||':'||(lease_until>now()) FROM instance_jobs WHERE instance=${x}`), '1:true');

  // An expired token is refused; a wrong echoed generation is not readiness.
  nudge(x);
  script.push(async call => {
    sql(`UPDATE instance_job_tokens SET expires_at=now()-interval '1 second' WHERE job=${String(call.body.job)} AND consumed_at IS NULL`);
    assert.equal((await values(call)).status, 404, 'expired token');
    return reply(200, { 'x-spitzli-generation': '7' });
  });
  await work();
  assert.equal(state(x), 'provisioning:0:retrying');
  assert.equal(jobs(x), 'apply:1:-:1');
  nudge(x);
  script.push(() => reply(200, { 'x-spitzli-generation': '1' }));
  await work();
  assert.equal(state(x), 'ready:1:ready');
  assert.equal(jobs(x), 'apply:1:applied:1');

  // A superseded generation is never delivered; a failing reconcile keeps the instance ready.
  const patch = (org: string, token: string, id: string, expectedGeneration: number, body: unknown) =>
    instances(org, token, `/${id}/values`, 'PATCH', { expectedGeneration, values: body });
  assert.equal((await patch(a.org, a.token, x, 1, { tenant: '3f2504e0-4f89-11d3-9a0c-0305e82c3302' })).status, 200);
  sql(`UPDATE instance_jobs SET lease_until=now()+interval '1 hour' WHERE instance=${x} AND generation=2`);
  assert.equal((await patch(a.org, a.token, x, 2, { tenant })).status, 200);
  sql(`UPDATE instance_jobs SET lease_until=now()-interval '1 second' WHERE instance=${x} AND generation=2`);
  script.push(call => {
    assert.equal(call.headers.get('idempotency-key'), `${x}-3`);
    assert.equal(call.body.generation, 3);
    return reply(500);
  });
  await work();
  assert.equal(jobs(x), 'apply:1:applied:1,apply:2:superseded:0,apply:3:-:1');
  assert.equal(state(x), 'ready:1:retrying');
  sql(`UPDATE instance_jobs SET failures=7 WHERE instance=${x} AND generation=3`);
  nudge(x);
  script.push(() => reply(503));
  await work();
  assert.equal(jobs(x), 'apply:1:applied:1,apply:2:superseded:0,apply:3:failed:8');
  assert.equal(state(x), 'ready:1:reconcile_failed');
  assert.equal(calls.some(call => call.headers.get('idempotency-key') === `${x}-2`), false);

  // SaaS-created instance: the worker generates and stores the missing value; a refusal pauses it.
  nudge(saas);
  let saasHash = '';
  script.push(async call => {
    saasHash = String(asRecord(asRecord(await (await values(call)).json()).values).BREAKGLASS_PASSWORD_HASH);
    return reply(403);
  });
  await work();
  assert.equal(state(saas), 'paused:0:paused');
  assert.equal(jobs(saas), 'apply:1:failed:1');
  assert.equal(sql(`SELECT field||':'||origin||':'||revision FROM instance_secrets WHERE instance=${saas}`), 'breakglass:generated:1');
  assert.equal(sql(`SELECT string_agg(field||':'||action||':'||coalesce(actor::text,'-'),',') FROM instance_secret_events WHERE instance=${saas}`),
    'breakglass:generate:-');
  const revealed = await instances(b.org, b.token, `/${saas}/secrets/breakglass/reveal`, 'POST', {});
  assert.equal(revealed.status, 200);
  const saasBreakglass = String(asRecord(await revealed.json()).value);
  assert(await Bun.password.verify(saasBreakglass, saasHash), 'delivered hash matches the stored generated value');
  assert.equal((await patch(b.org, b.token, saas, 1, { tenant })).status, 200);
  script.push(async call => {
    const again = String(asRecord(asRecord(await (await values(call)).json()).values).BREAKGLASS_PASSWORD_HASH);
    assert(await Bun.password.verify(saasBreakglass, again), 'generated value is kept');
    return reply(200, { 'x-spitzli-generation': '2' });
  });
  await work();
  assert.equal(state(saas), 'ready:2:ready');
  assert.equal(sql(`SELECT count(*) FROM instance_secret_events WHERE instance=${saas} AND action='generate'`), '1');
  assert.equal(sql(`SELECT count(*) FROM saas_installations WHERE organization=${b.org}`), '0', 'one owner per onboarding');

  // Two-key rotation: k2 becomes active, k1 stays readable. New writes use k2 and one
  // delivery carries values under both keys.
  api.kill();
  await api.exited;
  writeFileSync(config, JSON.stringify({ ...settings, instance_secrets: { active: 'k2',
    keys: { k1: 'instance-k1.key', k2: 'instance-k2.key' } } }));
  api = await launch([server, '--config', config, 'api'], apiEnv) as Subprocess;
  await ctx.ready();
  const rotated = `client-${randomBytes(12).toString('hex')}`;
  assert.equal((await patch(b.org, b.token, saas, 2, { client_secret: rotated })).status, 200);
  assert.equal(sql(`SELECT string_agg(field||':'||key_id,',' ORDER BY field) FROM instance_secrets WHERE instance=${saas}`),
    'breakglass:k1,client_secret:k2');
  script.push(async call => {
    const delivered = asRecord(asRecord(await (await values(call)).json()).values);
    assert.equal(delivered.ENTRA_CLIENT_SECRET, rotated, 'k2 value');
    assert(await Bun.password.verify(saasBreakglass, String(delivered.BREAKGLASS_PASSWORD_HASH)), 'k1 value');
    return reply(200, { 'x-spitzli-generation': '3' });
  });
  await work();
  assert.equal(state(saas), 'ready:3:ready');

  // Generation fencing: a values change while an apply holds its lease fences that apply out of value
  // reads, generation, token minting and token use; the newer generation is the one delivered.
  const digest = (n: number) => `decode('${createHash('sha256').update(String(n)).digest('hex')}','hex')`;
  assert.equal((await patch(b.org, b.token, saas, 3, { tenant })).status, 200);
  const [held, heldAttempt] = sql(`SELECT job||' '||attempt FROM claim_instance_job(ARRAY['eu'])`).split(' ');
  assert.equal(sql(`SELECT generation FROM instance_jobs WHERE id=${held}`), '4');
  assert.equal(sql(`SELECT instance_job_entries(${held},${heldAttempt}) IS NOT NULL`), 't');
  assert.equal(sql(`SELECT mint_instance_job_token(${held},${heldAttempt},${digest(1)})`), 't');
  const newer = '3f2504e0-4f89-11d3-9a0c-0305e82c3303';
  assert.equal((await patch(b.org, b.token, saas, 4, { tenant: newer })).status, 200);
  assert.equal(sql(`SELECT instance_job_entries(${held},${heldAttempt}) IS NULL`), 't');
  assert.equal(sql(`SELECT count(*) FROM instance_job_secrets(${held},${heldAttempt})`), '0');
  assert.equal(sql(`SELECT instance_job_artifact(${held},${heldAttempt}) IS NULL`), 't');
  assert.equal(sql(`SELECT mint_instance_job_token(${held},${heldAttempt},${digest(2)})`), 'f');
  assert.equal(sql(`SELECT consume_instance_job_token(${held},${digest(1)})`), 'invalid');
  assert.equal(sql(`SELECT store_instance_generated(${held},${heldAttempt},'{}','{}','{}','{}')`), 'f');
  // The runner still answers 202 for the old generation: superseded, and marked in flight (lease_until kept).
  assert.equal(sql(`SELECT finish_instance_job(${held},${heldAttempt},'progress','deploy',NULL,NULL)`), 't');
  assert.equal(sql(`SELECT outcome||':'||(lease_until IS NOT NULL) FROM instance_jobs WHERE id=${held}`), 'superseded:true');
  script.push(async call => {
    assert.equal(call.body.generation, 5);
    assert.equal(asRecord(asRecord(await (await values(call)).json()).values).ENTRA_TENANT_ID, newer);
    return reply(200, { 'x-spitzli-generation': '5' });
  });
  await work();
  assert.equal(state(saas), 'ready:5:ready');

  // finish_instance_job checks ownership again under the instance lock: no result for an unbound instance.
  assert.equal((await patch(b.org, b.token, saas, 5, { tenant })).status, 200);
  const [unbound, unboundAttempt] = sql(`SELECT job||' '||attempt FROM claim_instance_job(ARRAY['eu'])`).split(' ');
  const bWorkspace = sql(`SELECT organization FROM projects WHERE id=${b.project}`);
  sql(`SET session_replication_role=replica; UPDATE workspace_ownership SET organization=${a.org} WHERE workspace=${bWorkspace}`);
  assert.equal(sql(`SELECT finish_instance_job(${unbound},${unboundAttempt},'ready',NULL,6,NULL)`), 'f');
  sql(`SET session_replication_role=replica; UPDATE workspace_ownership SET organization=${b.org} WHERE workspace=${bWorkspace}`);
  assert.equal(state(saas), 'reconciling:5:ready');
  sql(`UPDATE instance_jobs SET outcome='failed',finished_at=now(),lease_until=NULL WHERE id=${unbound}`);

  // Deletion: 202 until absent, unclear or refused answers keep it open, then 204 with the report.
  const archive = (n: number) => `SELECT status FROM operator_archive_onboarded_organization(${a.org},'${rid(n)}',
    'https://staff.example.invalid','staff-subject','zitadel','https://directory.example.invalid',NULL)`;
  const deleting = await instances(a.org, a.token, `/${x}`, 'DELETE', { confirm: 'acme-prod' });
  assert.equal(deleting.status, 202);
  // The delete job waits for the grace period and never runs next to a live apply lease.
  const seen = calls.length;
  nudge(x);
  await work();
  assert.equal(calls.length, seen, 'no deletion within the grace period');
  sql(`UPDATE instances SET delete_after=now()-interval '1 second' WHERE id=${x}`);
  assert.equal((await instances(a.org, a.token, `/${x}/cancel-delete`, 'POST')).status, 409, 'grace period over');
  sql(`UPDATE instance_jobs SET outcome=NULL,finished_at=NULL,lease_until=now()+interval '1 hour' WHERE instance=${x} AND generation=3`);
  await work();
  assert.equal(calls.length, seen, 'no deletion next to a live apply lease');
  // An apply that ended without a final answer (202, superseded or a lapsed lease) may still run at the
  // runner: the delete waits until its lease lapsed more than 10 minutes ago.
  sql(`UPDATE instance_jobs SET outcome='superseded',finished_at=now(),lease_until=now()-interval '1 minute'
    WHERE instance=${x} AND generation=3`);
  await work();
  assert.equal(calls.length, seen, 'no deletion right after an in-flight apply');
  sql(`UPDATE instance_jobs SET lease_until=now()-interval '11 minutes' WHERE instance=${x} AND kind='apply' AND lease_until IS NOT NULL`);
  script.push(call => {
    assert.equal(call.method, 'DELETE');
    assert.equal(call.path, `/v2/instances/${x}`);
    assert.equal(call.headers.get('idempotency-key'), `${x}-4`);
    assert.equal(call.body.generation, 4);
    assert.equal(call.body.values_url, undefined);
    return reply(202, {}, { progress: 'dns_removal' });
  });
  await work();
  assert.equal(state(x), 'deleting:1:dns_removal');
  const absent = { dns: 'absent', server: 'absent', storage: 'absent' };
  for (const [answer, expected] of [
    [() => reply(204, { 'x-spitzli-generation': '4', 'x-spitzli-report': JSON.stringify({ ...absent, storage: 'present' }) }), 'retrying'],
    [() => reply(204, { 'x-spitzli-report': JSON.stringify(absent) }), 'retrying'],
    [() => reply(403), 'paused'],
  ] as const) {
    nudge(x);
    script.push(() => answer());
    await work();
    assert.equal(state(x), `deleting:1:${expected}`);
    assert.match(new TextDecoder().decode(sqlFails(archive(1)).stderr), /Organization still has instances/);
  }
  assert.equal(sql(`SELECT due_at>now()+interval '50 minutes' FROM instance_jobs WHERE instance=${x} AND kind='delete'`), 't');
  assert.equal(sql(`WITH staff AS MATERIALIZED (SELECT set_config('cloud.config_staff_issuer','https://staff.example.invalid',true),
    set_config('cloud.config_staff_subject','staff-subject',true))
    SELECT operator_resume_instance_delete(${x},'${rid(2)}') FROM staff`), 't');
  assert.equal(state(x), 'deleting:1:retrying');
  script.push(() => reply(204, { 'x-spitzli-generation': '4', 'x-spitzli-report': JSON.stringify(absent) }));
  await work();
  assert.equal(state(x), 'deleted:4:deleted');
  assert.equal(sql(`SELECT (SELECT count(*) FROM instance_secrets WHERE instance=${x})||':'||
    (SELECT count(*) FROM instance_values WHERE instance=${x})||':'||
    (SELECT count(*)>0 FROM instance_secret_events WHERE instance=${x})`), '0:0:true', 'deleted instances keep only events');
  assert.equal(sql(`SELECT outcome||':'||report::text FROM instance_jobs WHERE instance=${x} AND kind='delete'`),
    `deleted:${JSON.stringify(absent).replaceAll(':', ': ').replaceAll(',', ', ')}`);
  assert.equal(sql(archive(2)), 'archived');

  // Resolved values and tokens stay out of durable rows and worker logs; only the worker role may run the queue.
  const durable = sql(`SELECT concat((SELECT json_agg(j) FROM instance_jobs j), (SELECT json_agg(t) FROM instance_job_tokens t),
    (SELECT json_agg(e) FROM instance_secret_events e), (SELECT json_agg(v) FROM instance_values v),
    (SELECT json_agg(i) FROM instances i), (SELECT json_agg(a) FROM organization_audit a), (SELECT json_agg(s) FROM saas_audit s))`);
  const tokens = calls.map(call => call.body.values_token).filter(token => token !== undefined).map(String);
  const output = logs.join('\n');
  for (const secret of [clientSecret, rotated, breakglassHash, saasBreakglass, saasHash, ...tokens]) {
    assert.equal(durable.includes(secret), false, 'resolved value or token in a durable row');
    assert.equal(output.includes(secret), false, 'resolved value or token in worker logs');
  }
  assert.match(output, /instance job attempt/);
  assert.equal(sql(`SELECT string_agg(has_function_privilege('spitzli_api',f,'EXECUTE')::text,',') FROM unnest(ARRAY[
    'claim_instance_job(text[])','finish_instance_job(bigint,integer,text,text,bigint,jsonb)',
    'instance_job_secrets(bigint,integer)','consume_instance_job_token(bigint,bytea)']) f`), 'false,false,false,false');
  assert.equal(sql(`SELECT has_table_privilege('spitzli_worker','instance_job_tokens','SELECT')`), 'f');
  await runner.stop(true);
}
