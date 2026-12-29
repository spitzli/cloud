import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { challenge, type ConsoleConfig, type Fetch } from '../apps/console/auth';
import { createConsole } from '../apps/console/server';
import { asRecord } from '../tests/client';
import issuers from '../tests/customer-issuers.json';
import limits from '../tests/customer-invitation-limits.json';
import { accountAudience, accountClient, type startIssuer } from '../tests/issuer';

type Context = {
  dir: string;
  server: string;
  issuer: ReturnType<typeof startIssuer>;
  publicOrigin: string;
  ca: string;
  staff: string;
  staffSubject: string;
  /** The account profile's admission claim (provider organization of the account). */
  homeClaim: string;
  /** Settings of the running operator config-serve (SaaS, accounts, operator identity). */
  operatorSettings: Record<string, unknown>;
  operatorEnv: Record<string, string>;
  /** An owner of another, already onboarded organization. */
  other: { org: string; token: string };
  /** Self-service onboarding through the portal profile. */
  onboard(this: void, subject: string, slug: string): Promise<{ org: string }>;
  /** Creates an instance of the active SaaS-mode offering revision. */
  createInstance(this: void, org: string, token: string, project: string, slug: string): Promise<Response>;
  sql(this: void, statement: string): string;
  launch(this: void, command: string[], settings: Record<string, string>): Promise<unknown>;
  port(this: void): Promise<number>;
  until(this: void, label: string, predicate: () => boolean | Promise<boolean>): Promise<void>;
  /** Runs the statements in one admin transaction that stays open for `seconds`. */
  holding(this: void, statements: string[], seconds?: number, after?: string[]): { held: Promise<void>; exited: Promise<number> };
  waitingOnLock(this: void, role: string, label: string): Promise<void>;
};

const hex = () => randomBytes(16).toString('hex');

// Operator invitation of a customer company (target note rule 9): invite → first
// sign-in makes the account owner of a bound organization → "Einrichtung starten"
// orders the one SaaS instance. Invitations are selected by verified token claims only.
export async function testCustomerOnboarding(ctx: Context) {
  const { dir, server, issuer, publicOrigin, ca, staff, staffSubject, homeClaim, other, sql, launch, port, until, holding,
    waitingOnLock } = ctx;
  sql(`GRANT EXECUTE ON FUNCTION claim_maylily_window(), operator_begin_customer_invitation(text,text,text,text,text,text,text,text,text,text,text),
    operator_finish_customer_invitation(text,text,text,text,text,text,text), operator_list_customer_invitations(bigint,text),
    operator_read_customer_invitation(bigint), operator_revoke_customer_invitation(bigint,text,text,text,text,text,boolean),
    operator_reconcile_customer_invitation(bigint,text,text,text,text,text),
    operator_claim_customer_cleanup(bigint,text,text,text,text,text),
    operator_customer_invitation_removed(bigint,text,boolean,text,text,text,text,text,text),
    operator_customer_invitation_cleanups(text,text),
    expire_customer_invitations(text),
    read_identity_organization_binding(bigint), finish_identity_organization_binding(bigint,text,text,text,text),
    begin_scoped_identity_organization_binding(bigint,bigint,text,text,text,text,text,text,text,text,text[],boolean),
    detach_identity_organization_binding(bigint,bigint,text,text,text,text,text)
    TO sandbox_instances_config`);

  // Direct SQL fixtures bypass the Rust caller. Keep fixture IDs outside
  // the current production timestamp range and use a nonzero slot.
  let fixtureSequence = 0n;
  const fixtureId = () => (8000000000000000000n + (++fixtureSequence << 22n) + 4096n).toString();
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  for (const [value, accepted] of issuers) {
    const check = () => sql(`SELECT customer_issuer(${literal(String(value))})`);
    if (accepted) assert.equal(check(), value);
    else assert.throws(check, Error, String(value));
  }

  // Identity plugin with organization account invitations.
  const grpc = `127.0.0.1:${await port()}`;
  const pluginToken = randomBytes(32).toString('hex');
  writeFileSync(resolve(dir, 'identity-fixture.token'), pluginToken, { mode: 0o600 });
  writeFileSync(resolve(dir, 'identity-fixture.yml'), 'name: fixture-identity\nkind: identity\nversion: 0.1.0\nsaas: true\n');
  // Switches of the fixture (an older plugin without the removal guard, foreign accounts).
  const fixtureControl = resolve(dir, 'identity-fixture-control');
  mkdirSync(fixtureControl, { recursive: true });
  await launch([resolve('target/debug/identity-fixture')], {
    PROVIDER_LISTEN: grpc, PROVIDER_ISSUER: issuer.origin, PROVIDER_TOKEN: pluginToken, PROVIDER_CONTROL_DIR: fixtureControl,
  });
  const operatorAddress = `127.0.0.1:${await port()}`;
  const config = resolve(dir, 'customer-onboarding-operator.yml');
  writeFileSync(config, JSON.stringify({
    ...ctx.operatorSettings,
    identity_plugins: { 'fixture-identity': { manifest: 'identity-fixture.yml', endpoint: `http://${grpc}`,
      issuer: issuer.origin, token_file: 'identity-fixture.token' } },
    identity_provider: { organizations: { plugin: 'fixture-identity', subjects: [staffSubject],
      allow_provisioning: true, allow_account_invitations: true } },
  }));
  // The expiry sweep runs every second here (production: every 10 minutes).
  await launch([server, '--config', config, 'config-serve'], { ...ctx.operatorEnv, CLOUD_CONFIG_LISTEN: operatorAddress,
    CLOUD_INVITATION_EXPIRY_SECONDS: '1' });
  const operator = (path: string, method = 'GET', body?: object, token = staff) =>
    fetch(`http://${operatorAddress}/v1/operator${path}`, {
      method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
    });
  const invite = (body: object, token = staff) => operator('/customer-invitations', 'POST', body, token);
  const list = async (before = '') => asRecord(await (await operator(`/customer-invitations${before && `?before=${before}`}`)).json());
  const idOf = (key: string) => sql(`SELECT id FROM customer_invitations WHERE operation_key='${key}'`);
  // action:actor[:detail], the actor being the staff subject, `account` or `system`.
  const eventsOf = (where: string) => sql(`SELECT string_agg(e.action||':'||CASE e.actor WHEN 'staff' THEN e.staff_subject
    ELSE e.actor END||coalesce(':'||e.detail,''),',' ORDER BY e.id) FROM customer_invitation_events e WHERE e.action<>'cleanup_requested' AND ${where}`);
  const events = (key: string) => eventsOf(`e.invitation=(SELECT id FROM customer_invitations WHERE operation_key='${key}')`);
  const keyEvents = (key: string) => eventsOf(`e.invitation IS NULL AND e.operation_key='${key}'`);
  // state:provider_cleanup:hold reason
  const cleanup = (key: string) => sql(`SELECT state||':'||provider_cleanup||':'||coalesce(cleanup_hold,'-')
    FROM customer_invitations WHERE operation_key='${key}'`);
  // Makes a pending recheck or backoff due now (never creates one).
  const due = (key: string) => sql(`UPDATE customer_invitations SET cleanup_recheck_at=CASE WHEN cleanup_recheck_at IS NOT NULL
    THEN clock_timestamp() END,
    removing_since=CASE WHEN removing_since IS NOT NULL THEN clock_timestamp()-interval '3 minutes' END,
    next_cleanup_at=CASE WHEN next_cleanup_at IS NOT NULL THEN clock_timestamp() END
    WHERE operation_key='${key}'`);
  const pause = () => new Promise(done => setTimeout(done, 2500));
  // The sweep (every second) leaves the cleanup open while its recheck, backoff, hold or block lasts.
  const staysOpen = async (key: string, expected = 'revoked:true:-') => {
    assert.equal(cleanup(key), expected);
    await pause();
    assert.equal(cleanup(key), expected, `${key} stays open`);
  };
  const row = async (key: string) => ((await list()).items as Record<string, unknown>[]).find(item => item.id === idOf(key));
  await until('customer invitation operator API', async () => (await operator('/customer-invitations')).ok);

  // The sandbox sweep cannot race these uncommitted observations. Advance only
  // the recheck timestamp to model the elapsed five minutes.
  const testKey = hex();
  const seed = `BEGIN; INSERT INTO customer_invitations(id,operation_key,name,slug,provider_instance,issuer,state,
    staff_issuer,staff_subject,request_id,provider_cleanup,external_id,subject)
    VALUES (${fixtureId()},'${testKey}','Test','cleanup-test','test','https://id.example','revoked','staff','tester','${hex()}',true,'org','owner');`;
  const target = `WHERE operation_key='${testKey}'`;
  const lease = (token: string) => `SELECT operation_key,confirmed FROM operator_claim_customer_cleanup(
    (SELECT id FROM customer_invitations ${target}),'${token}','test','https://id.example','staff','tester')`;
  const resultSql = (token: string, failure?: string) => `SELECT operator_customer_invitation_removed(
    (SELECT id FROM customer_invitations ${target}),${failure ? `NULL,NULL,'${failure}'` : "'org',false,NULL"},
    '${token}','staff','tester','test','https://id.example');`;
  const observe = (failure?: string) => {
    const token = hex();
    return `DO $$ BEGIN PERFORM 1 FROM (${lease(token)}) claimed; ASSERT FOUND; END $$; ${resultSql(token, failure)}`;
  };
  const expireLease = `UPDATE customer_invitations SET removing_since=now()-interval '3 minutes'
    ${target} AND removing_since IS NOT NULL;`;
  const elapsed = `UPDATE customer_invitations SET cleanup_recheck_at=clock_timestamp()-interval '1 second'
    ${target} AND cleanup_recheck_at IS NOT NULL;`;
  assert.equal(sql(`${seed} ${observe()} ${observe()} ${elapsed} ${observe()} ROLLBACK`), 't\nt\nf');
  for (const failure of ['verified_account', 'foreign_account', 'provider_uncertain', 'provider_unavailable', 'removal_unguarded']) {
    assert.equal(sql(`${seed} ${observe()} ${observe(failure)} ${expireLease} ${elapsed} ${observe()}
      SELECT cleanup_recheck_at>clock_timestamp()+interval '4 minutes' FROM customer_invitations ${target};
      ${elapsed} ${observe()} ROLLBACK`), 't\nt\nt\nt\nf', failure);
  }
  assert.equal(sql(`${seed} ${observe('provider_unavailable')}
    SELECT removing_since IS NULL,removing_request IS NULL,next_cleanup_at>now() FROM customer_invitations ${target};
    UPDATE customer_invitations SET next_cleanup_at=now() ${target};
    SELECT count(*) FROM operator_customer_invitation_cleanups('test','https://id.example') WHERE operation_key='${testKey}';
    ROLLBACK`), 't\nt|t|t\n1');
  const wrong = hex();
  assert.equal(sql(`${seed} ${lease(wrong)};
    ${resultSql(wrong).replace("'org',false", "'wrong',true")}
    SELECT provider_cleanup,removing_request,cleanup_recheck_at IS NULL FROM customer_invitations ${target};
    ROLLBACK`), `${testKey}|f\nt\nt|${wrong}|t`);
  // A blocker appearing during a provider call must not hide a contradictory result.
  const blockedToken = hex();
  assert.equal(sql(`${seed} ${observe()}
    DO $$ BEGIN PERFORM 1 FROM (${lease(blockedToken)}) claimed; ASSERT FOUND; END $$;
    UPDATE customer_invitations SET conflict_external_id='org' ${target};
    ${resultSql(blockedToken, 'provider_uncertain')}
    SELECT cleanup_recheck_at IS NULL FROM customer_invitations ${target}; ROLLBACK`), 't\nt\nt');
  // Twenty-one fresh requests must not displace an overdue retry.
  assert.equal(sql(`${seed} UPDATE customer_invitations SET cleanup_attempts=1,next_cleanup_at=now()-interval '1 hour' ${target};
    INSERT INTO customer_invitations(id,operation_key,name,slug,provider_instance,issuer,state,
      staff_issuer,staff_subject,request_id,provider_cleanup,external_id,subject)
    SELECT ${fixtureId()} + i,md5(i::text),'New','cleanup-new','test','https://id.example','revoked','staff','tester','${hex()}',true,'org-'||i,'subject-'||i
      FROM generate_series(1,21) i;
    SELECT count(*),min(ordinality) FILTER (WHERE operation_key='${testKey}')
      FROM operator_customer_invitation_cleanups('test','https://id.example') WITH ORDINALITY; ROLLBACK`), '20|1');

  // Operator: staff only, reserved and taken slugs refused, invalid emails are 400,
  // a provider failure leaves a pending invitation that "retry" finishes with its stored key.
  const key = hex();
  const company = { operationKey: key, name: 'Kappa GmbH', slug: 'kappa', email: 'flaky-owner@kappa.example',
    givenName: 'Kim', familyName: 'Kappa' };
  assert.equal((await invite(company, other.token)).status, 401, 'customer token');
  const refusedKey = hex();
  for (const slug of ['admin', 'acme', 'i42', 'Kappa', 'kappa-']) {
    assert.equal((await invite({ ...company, operationKey: slug === 'acme' ? refusedKey : hex(), slug })).status, 409, slug);
  }
  // A refusal without an invitation is recorded under its operation key; identical repeats count on one row.
  assert.equal((await invite({ ...company, operationKey: refusedKey, slug: 'acme' })).status, 409);
  assert.equal(keyEvents(refusedKey), `rejected:${staffSubject}:slug_unavailable`);
  assert.equal(sql(`SELECT repeats||':'||(last_request_id<>request_id) FROM customer_invitation_events
    WHERE operation_key='${refusedKey}'`), '2:true');
  // Repeats count only for the same staff issuer and subject.
  sql(`SELECT customer_event(NULL,'${refusedKey}','rejected','slug_unavailable','staff','https://other-issuer.example',
    '${staffSubject}',NULL,'${hex()}')`);
  assert.equal(sql(`SELECT string_agg(repeats||':'||staff_issuer,',' ORDER BY id) FROM customer_invitation_events
    WHERE operation_key='${refusedKey}'`), `2:${issuer.origin},1:https://other-issuer.example`);
  // The plugin contract (tests/customer-invitation-limits.json, shared with the Core unit test and the panel):
  // ASCII email of at most 200 bytes with a local part of at most 64, names of at most 100 bytes without control characters.
  for (const email of limits.emails.invalid) {
    assert.equal((await invite({ ...company, operationKey: hex(), email })).status, 400, email);
  }
  for (const name of limits.names.invalid) {
    for (const field of ['name', 'givenName', 'familyName']) {
      assert.equal((await invite({ ...company, operationKey: hex(), [field]: name })).status, 400, `${field} ${name.slice(0, 8)}`);
    }
  }
  // The table enforces the same rules (normalized lower-case email); the valid cases pass in a rolled back transaction.
  const insert = (fields: { name?: string; email?: string; given?: string }) => `BEGIN; INSERT INTO customer_invitations(id,
    operation_key,name,slug,email,given_name,family_name,provider_instance,issuer,state,staff_issuer,staff_subject,request_id)
    VALUES (${fixtureId()},'${hex()}',${literal(fields.name ?? 'Check AG')},'check-ag',${literal(fields.email ?? 'c@check.example')},
    ${literal(fields.given ?? 'C')},'Ag','fixture-identity','${issuer.origin}','pending','${issuer.origin}','${staffSubject}',
    '${hex()}'); ROLLBACK`;
  for (const email of [...limits.emails.invalid, 'Owner@kappa.example']) assert.throws(() => sql(insert({ email })), Error, email);
  for (const name of limits.names.invalid) {
    assert.throws(() => sql(insert({ name })), Error, `name ${JSON.stringify(name)}`);
    assert.throws(() => sql(insert({ given: name })), Error, `given ${JSON.stringify(name)}`);
  }
  for (const email of limits.emails.valid) sql(insert({ email }));
  for (const name of limits.names.valid) sql(insert({ name, given: name }));
  const { name, email: paddedEmail, expectedName, expectedEmail } = limits.normalization;
  const normalized = `SELECT name,given_name,family_name,email FROM customer_invitations WHERE slug='normalize-ag'`;
  const expected = [expectedName, expectedName, expectedName, expectedEmail].join('|');
  assert.equal(sql(`BEGIN; SET cloud.candidate_id='${fixtureId()}'; SELECT status FROM operator_begin_customer_invitation('${hex()}',${literal(name)},'normalize-ag',
    ${literal(paddedEmail)},${literal(name)},${literal(name)},'test','https://id.example','${hex()}','staff','tester');
    ${normalized}; ROLLBACK`), `pending\n${expected}`);
  assert.throws(() => sql(insert({ name })), Error, 'only canonical names may be stored');
  assert.equal((await invite({ ...company, operationKey: 'not-a-key' })).status, 400);
  const invitation = () => sql(`SELECT state||':'||coalesce(external_id,'-')||':'||coalesce(subject,'-') FROM customer_invitations WHERE operation_key='${key}'`);
  assert.equal((await invite(company)).status, 502, 'provider refused');
  assert.equal(invitation(), 'pending:-:-');
  assert.equal(sql(`SELECT (inviting_since IS NULL)::text FROM customer_invitations WHERE operation_key='${key}'`),
    'true', 'a definite refusal ends the provider call');
  const retried = await operator(`/customer-invitations/${idOf(key)}/retry`, 'POST');
  assert.equal(retried.status, 200, 'retry with the stored key');
  const receipt = asRecord(await retried.json());
  assert.equal(receipt.state, 'invited');
  assert.equal(receipt.organizationId, `org-${key}`);
  assert.match(retried.headers.get('x-request-id') ?? '', /^[0-9a-f]{32}$/);
  assert.equal(invitation(), `invited:org-${key}:invited-${key}`);
  const replay = asRecord(await (await invite(company)).json());
  assert.equal(replay.id, receipt.id, 'retries return the same invitation');
  assert.equal((await operator(`/customer-invitations/${idOf(key)}/retry`, 'POST')).status, 200, 'retry replays');
  assert.equal((await invite({ ...company, name: 'Other' })).status, 409, 'same key, other inputs');
  const takenKey = hex();
  assert.equal((await invite({ ...company, operationKey: takenKey })).status, 409, 'slug taken by an invitation');
  assert.equal(keyEvents(takenKey), `rejected:${staffSubject}:slug_unavailable`);
  // A second invitation whose provider outcome stays unknown cannot be joined.
  const pendingKey = hex();
  assert.equal((await invite({ ...company, operationKey: pendingKey, slug: 'lambda', email: 'flaky-l@lambda.example' })).status, 502);
  assert.deepEqual(((await list()).items as Record<string, unknown>[]).map(item => [item.slug, item.state]),
    [['lambda', 'pending'], ['kappa', 'invited']]);

  // The retired raw routes cannot bypass the customer invitation lifecycle.
  assert.equal((await operator('/identity-organizations/invitations', 'POST', {})).status, 405);
  assert.equal((await operator(`/identity-organizations/invitations/${hex()}`, 'DELETE')).status, 404);

  const padded = { name, email: paddedEmail, givenName: name, familyName: name };
  const paddedKey = hex();
  assert.equal((await invite({ ...padded, operationKey: paddedKey, slug: 'normalize-ag' })).status, 200);
  assert.equal(sql(normalized), expected);
  assert.equal((await operator(`/customer-invitations/${idOf(paddedKey)}`, 'DELETE')).status, 200);

  // A conflict with another invitation cannot use its unique binding fields.
  const boundKey = hex();
  assert.equal(sql(`BEGIN; SET cloud.candidate_id='${fixtureId()}'; SELECT status FROM operator_begin_customer_invitation('${boundKey}','Bound','bound-ag',
    'owner@bound.example','B','Ag','fixture-identity','${issuer.origin}','${boundKey}','staff','tester');
    SELECT operator_finish_customer_invitation('${boundKey}','org-${key}','other-subject','${boundKey}','staff','tester',NULL);
    SELECT cleanup,blocker FROM operator_revoke_customer_invitation(
      (SELECT id FROM customer_invitations WHERE operation_key='${boundKey}'),'${hex()}','staff','tester',
      'fixture-identity','${issuer.origin}',true);
    SELECT conflict_external_id FROM customer_invitations WHERE operation_key='${boundKey}';
    SELECT count(*) FROM operator_customer_invitation_cleanups('fixture-identity','${issuer.origin}')
      WHERE operation_key='${boundKey}'; ROLLBACK`), `pending\nconflict\nt|linked_elsewhere\norg-${key}\n0`);

  // Core API: invited accounts carry their provider organization in the admission claim.
  const email = company.email;
  const claim = (organization: string) => ({ [homeClaim]: organization });
  const customer = issuer.accountToken(`invited-${key}`, true, {}, email, claim(`org-${key}`));
  const pendingCustomer = issuer.accountToken(`invited-${pendingKey}`, true, {}, 'flaky-l@lambda.example', claim(`org-${pendingKey}`));
  const stranger = issuer.accountToken('uninvited-directory-user', true, {}, 'stranger@kappa.example', claim('org-unknown'));
  const visitor = issuer.accountToken('home-visitor', true, {}, 'visitor@example.invalid', claim('home'));
  const api = (path: string, token: string, method = 'GET', body?: object) => fetch(`${publicOrigin}${path}`, {
    method, tls: { ca }, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
  });
  assert.deepEqual(asRecord(await (await api('/v1/account/customer-setup', customer)).json()),
    { name: 'Kappa GmbH', slug: 'kappa', state: 'invited' });
  // Dynamic admission: unlinked and uninvited provider organizations get 403 on every account route.
  for (const token of [stranger, pendingCustomer]) {
    for (const [path, method] of [['/v1/account/customer-setup', 'GET'], ['/v1/account/customer-setup/join', 'POST'],
      ['/v1/account/workspaces', 'GET']] as const) {
      assert.equal((await api(path, token, method)).status, 403, path);
    }
  }
  for (const token of [visitor, other.token]) {
    assert.equal((await api('/v1/account/customer-setup', token)).status, 404);
    assert.equal((await api('/v1/account/customer-setup/join', token, 'POST')).status, 404);
    assert.equal((await api('/v1/account/customer-setup/start', token, 'POST')).status, 404);
  }
  assert.equal(sql(`SELECT count(*) FROM identities WHERE subject IN ('uninvited-directory-user','home-visitor','invited-${pendingKey}')`), '0',
    'no principal, no organization for accounts without a confirmed invitation');
  assert.equal((await api('/v1/account/customer-setup/start', customer, 'POST')).status, 404, 'start before joining');

  // The slug is reserved in every namespace while the invitation is open.
  assert.equal((await api('/v1/account/organizations', other.token, 'POST', { name: 'Squatter', slug: 'kappa' })).status, 409,
    'organization create');
  assert.equal((await api(`/v1/account/organizations/${other.org}`, other.token, 'PATCH', { slug: 'kappa' })).status, 409,
    'organization rename');
  const otherProject = sql(`SELECT project FROM organization_onboardings WHERE organization=${other.org}`);
  assert.equal((await ctx.createInstance(other.org, other.token, otherProject, 'kappa')).status, 409, 'instance create');

  // Under concurrency (READ COMMITTED, slug lock before every check): an invitation committed while an
  // organization and an instance create wait on the slug wins ...
  const rhoKey = hex();
  const rho = holding([`SELECT lock_slug('rho-ag')`, `INSERT INTO customer_invitations(id,operation_key,name,slug,email,given_name,
    family_name,provider_instance,issuer,state,staff_issuer,staff_subject,request_id) VALUES (${fixtureId()},'${rhoKey}','Rho AG',
    'rho-ag','owner@rho.example','Rho','Ag','fixture-identity','${issuer.origin}','pending','${issuer.origin}','${staffSubject}','${hex()}')`]);
  await rho.held;
  const creates = Promise.all([api('/v1/account/organizations', other.token, 'POST', { name: 'Rho', slug: 'rho-ag' }),
    ctx.createInstance(other.org, other.token, otherProject, 'rho-ag')]);
  await until('both creates wait on the slug lock', () =>
    sql(`SELECT count(*) FROM pg_stat_activity WHERE usename='sandbox_api' AND wait_event_type='Lock'`) === '2');
  assert.deepEqual((await creates).map(response => response.status), [409, 409], 'creates after the invitation');
  assert.equal(await rho.exited, 0);
  assert.equal(sql(`SELECT count(*) FROM instances WHERE slug='rho-ag'`), '0');
  assert.equal(sql(`SELECT count(*) FROM organizations WHERE slug='rho-ag'`), '0');
  sql(`UPDATE customer_invitations SET state='revoked',email=NULL,given_name=NULL,family_name=NULL WHERE operation_key='${rhoKey}'`);
  // ... and an organization slug committed while an invitation waits wins too.
  const otherSlug = sql(`SELECT slug FROM organizations WHERE id=${other.org}`);
  const tau = holding([`SELECT lock_slug('tau-ag')`, `UPDATE organizations SET slug='tau-ag' WHERE id=${other.org}`]);
  await tau.held;
  const tauKey = hex();
  const inviting = invite({ ...company, operationKey: tauKey, name: 'Tau AG', slug: 'tau-ag', email: 'owner@tau.example' });
  await waitingOnLock('sandbox_instances_config', 'the invitation waits on the slug lock');
  assert.equal((await inviting).status, 409, 'invitation after the organization');
  assert.equal(await tau.exited, 0);
  assert.equal(idOf(tauKey), '');
  sql(`UPDATE organizations SET slug='${otherSlug}' WHERE id=${other.org}`);

  // A token of another provider organization, or with another email, never joins the invitation.
  const foreign = issuer.accountToken(`invited-${key}`, true, {}, email, claim('home'));
  const renamed = issuer.accountToken(`invited-${key}`, true, {}, 'someone-else@kappa.example', claim(`org-${key}`));
  for (const token of [foreign, renamed]) {
    const refused = await api('/v1/account/customer-setup/join', token, 'POST');
    assert.equal(refused.status, 409);
    assert.equal(asRecord(asRecord(await refused.json()).failure).field, 'invitation');
  }
  assert.equal(sql(`SELECT count(*) FROM organizations WHERE slug='kappa'`), '0');
  assert.equal(sql(`SELECT count(*) FROM identities WHERE subject='invited-${key}'`), '0', 'a refused join commits no principal');

  // First sign-in through the Console: the invited account becomes owner, no instance yet.
  const consoleConfig: ConsoleConfig = { issuer: issuer.origin, key: randomBytes(32), bind: '127.0.0.1', port: 3000,
    origin: 'https://console.fixture.test', coreOrigin: publicOrigin, clientId: 'fixture-product-client', scopes: 'openid',
    accounts: { clientId: accountClient, scopes: `openid email audience:${accountAudience}` } };
  let token = customer;
  let challengeSent = '';
  const fetcher: Fetch = (url, init) => {
    if (url === `${issuer.origin}/.well-known/openid-configuration`) {
      return Promise.resolve(Response.json({ issuer: issuer.origin, authorization_endpoint: `${issuer.origin}/authorize`,
        token_endpoint: `${issuer.origin}/token` }));
    }
    if (url === `${issuer.origin}/token`) {
      assert(init?.body instanceof URLSearchParams);
      assert.equal(challenge(init.body.get('code_verifier') ?? ''), challengeSent);
      return Promise.resolve(Response.json({ token_type: 'Bearer', access_token: token, expires_in: 300 }));
    }
    return fetch(url, { ...init, tls: { ca } });
  };
  const browser = createConsole(consoleConfig, fetcher);
  const callback = async (bearer: string) => {
    token = bearer;
    const kickoff = await browser(new Request(`${consoleConfig.origin}/account/sign-in`));
    const authorize = new URL(kickoff.headers.get('location') ?? '');
    challengeSent = authorize.searchParams.get('code_challenge') ?? '';
    const login = kickoff.headers.getSetCookie()[0]?.split(';')[0] ?? '';
    return browser(new Request(`${consoleConfig.origin}/api/account/callback?code=fixture&state=${
      encodeURIComponent(authorize.searchParams.get('state') ?? '')}`, { headers: { cookie: login } }));
  };
  const signIn = async (bearer: string) => {
    const done = await callback(bearer);
    assert.equal(done.headers.get('location'), '/account');
    const session = done.headers.getSetCookie().find(value => value.startsWith('__Host-spitzli-account-session='));
    assert(session);
    return (path: string, method = 'GET') => browser(new Request(consoleConfig.origin + path, { method, headers: {
      cookie: session.split(';')[0]!, ...(method === 'POST' ? { origin: consoleConfig.origin, 'content-type': 'application/x-www-form-urlencoded' } : {}),
    }, ...(method === 'POST' ? { body: '' } : {}) }));
  };
  // An uninvited directory account is refused: no session, no principal, no organization.
  const refused = await callback(stranger);
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /Konto noch nicht freigegeben/);
  assert(!refused.headers.getSetCookie().some(value => value.startsWith('__Host-spitzli-account-session=')));
  assert.equal(sql(`SELECT count(*) FROM identities WHERE subject='uninvited-directory-user'`), '0');

  const page = await signIn(customer);
  const joined = asRecord(await (await api('/v1/account/customer-setup', customer)).json());
  assert.equal(joined.state, 'joined');
  assert.equal(joined.role, 'owner');
  const org = String(joined.organization);
  assert.equal(sql(`SELECT m.role FROM organization_memberships m JOIN identities i ON i.principal=m.principal
    WHERE i.subject='invited-${key}' AND m.organization=${org}`), 'owner');
  assert.equal(sql(`SELECT slug||':'||name FROM organizations WHERE id=${org}`), 'kappa:Kappa GmbH');
  assert.equal(sql(`SELECT (given_name IS NULL AND family_name IS NULL AND email IS NOT NULL)::text FROM customer_invitations
    WHERE operation_key='${key}'`), 'true', 'the names are erased at the join, the email at the archive');
  // The link keeps the provider key and name, so provisioning it again finds the same organization.
  assert.equal(sql(`SELECT state||':'||external_id||':'||provider_instance||':'||provisioning_key||':'||provisioning_name
    FROM identity_organization_links WHERE organization=${org}`),
  `linked:org-${key}:fixture-identity:organization-invite-customer-${key}:Kappa GmbH · kappa`);
  assert.equal(sql(`SELECT count(*) FROM instances WHERE organization=${org}`), '0', 'no instance before the start');
  assert.equal(sql(`SELECT count(*) FROM saas_installations WHERE organization=${org}`), '0');
  assert.equal(asRecord(await (await api('/v1/account/customer-setup/join', customer, 'POST')).json()).organization, org, 'join replays');
  await signIn(customer);
  assert.equal(sql(`SELECT count(*) FROM organizations WHERE slug='kappa'`), '1', 'a repeated sign-in creates nothing');
  assert.match(await (await page('/account')).text(), /Einrichtung starten/);
  // Only owners and admins may start; a demoted member sees why instead of the button.
  sql(`UPDATE organization_memberships SET role='member' WHERE organization=${org}`);
  assert.equal(asRecord(await (await api('/v1/account/customer-setup', customer)).json()).role, 'member');
  const memberPage = await (await page('/account')).text();
  assert.doesNotMatch(memberPage, /Einrichtung starten/);
  assert.match(memberPage, /Nur Inhaber und Admins der Organisation können sie starten/);
  sql(`UPDATE organization_memberships SET role='owner' WHERE organization=${org}`);
  assert.equal((await operator(`/customer-invitations/${idOf(key)}`, 'DELETE')).status, 409, 'no revoke after the join');

  // Joined: the instance slug stays reserved and the organization keeps its slug until the start.
  assert.equal((await ctx.createInstance(other.org, other.token, otherProject, 'kappa')).status, 409);
  assert.equal((await api(`/v1/account/organizations/${org}`, customer, 'PATCH', { slug: 'kappa-renamed' })).status, 409);
  assert.equal((await api(`/v1/account/organizations/${org}`, customer, 'PATCH', { name: 'Kappa Holding' })).status, 200);
  sql(`UPDATE organizations SET name='Kappa GmbH' WHERE id=${org}`);

  // Tenant isolation: the new owner reaches only its own organization.
  assert.equal((await api(`/v1/account/organizations/${other.org}`, customer)).status, 404);
  assert.equal((await api(`/v1/account/organizations/${other.org}/instances`, customer)).status, 404);
  assert.equal((await api(`/v1/account/organizations/${org}/instances`, other.token)).status, 404);
  assert.equal((await api(`/v1/account/organizations/${org}`, stranger)).status, 403, 'unknown accounts hold no principal');
  assert.equal((await api('/v1/account/customer-setup/start', other.token, 'POST', { organization: org })).status, 404,
    'a body naming the organization selects nothing');

  // Without an active SaaS plan the start orders nothing, says why and keeps the invitation joined.
  const control = sql(`SELECT managed||','||coalesce(active,'') FROM saas_control`).split(',');
  sql(`UPDATE saas_control SET managed=true, active=NULL`);
  const planless = await api('/v1/account/customer-setup/start', customer, 'POST');
  assert.equal(planless.status, 503);
  assert.equal(asRecord(asRecord(await planless.json()).failure).field, 'saasPlan');
  const planlessPage = await page('/account/customer-setup/start', 'POST');
  assert.equal(planlessPage.status, 503);
  assert.match(await planlessPage.text(), /noch kein SaaS-Angebot aktiv/);
  assert.equal(sql(`SELECT state FROM customer_invitations WHERE operation_key='${key}'`), 'joined');
  assert.equal(sql(`SELECT count(*) FROM instances WHERE organization=${org}`), '0');
  assert.match(control[0] ?? '', /^(true|false)$/);
  sql(`UPDATE saas_control SET managed=${control[0] === 'true'}, active=${control[1] ? `'${control[1]}'` : 'NULL'}`);

  // "Einrichtung starten" orders exactly one instance of the SaaS offering under the invited slug,
  // even when the organization slug changed meanwhile.
  sql(`UPDATE organizations SET slug='kappa-org' WHERE id=${org}`);
  const started = await page('/account/customer-setup/start', 'POST');
  assert.equal(started.status, 303);
  assert.equal(started.headers.get('location'), `/account/organizations/${org}/instances`);
  const setupOffering = sql(`SELECT offering FROM instances WHERE organization=${org}`);
  const replayed = await api('/v1/account/customer-setup/start', customer, 'POST');
  assert.equal(replayed.status, 200);
  assert.deepEqual(asRecord(await replayed.json()), { name: 'Kappa GmbH', slug: 'kappa', state: 'started', role: 'owner',
    organization: org, project: sql(`SELECT project FROM organization_onboardings WHERE organization=${org}`), provisioning: 'provisioning' });
  assert.equal(sql(`SELECT string_agg(slug||':'||state||':'||address,',') FROM instances WHERE organization=${org}`),
    'kappa:provisioning:kappa.apps.example.invalid');
  assert.equal(sql(`SELECT string_agg(j.kind||':'||j.generation,',') FROM instance_jobs j JOIN instances i ON i.id=j.instance
    WHERE i.organization=${org}`), 'apply:1');
  assert.equal(sql(`SELECT count(*) FROM saas_installations WHERE organization=${org}`), '0');
  const instances = asRecord(await (await api(`/v1/account/organizations/${org}/instances`, customer)).json());
  assert.equal((instances.items as unknown[]).length, 1);
  assert.doesNotMatch(await (await page('/account')).text(), /Einrichtung starten/);
  await signIn(customer);

  // Audit: staff invitation, provider refusal, confirmation, refused joins, join, refused start (twice, one
  // row) and start, each with fixed codes and request IDs.
  assert.equal(events(key), [`invite:${staffSubject}`, `rejected:${staffSubject}:provider_rejected`, `invited:${staffSubject}`,
    `rejected:${staffSubject}:operation_key_reused`, 'rejected:account:token_organization_differs',
    'rejected:account:token_email_differs', 'joined:account', `rejected:${staffSubject}:revoke_after_join`,
    'rejected:account:start_no_saas_plan', 'started:account'].join(','));
  assert.equal(sql(`SELECT repeats FROM customer_invitation_events WHERE detail='start_no_saas_plan'
    AND invitation=${idOf(key)}`), '2');
  assert.equal(sql(`SELECT count(*) FROM customer_invitation_events e JOIN customer_invitations c ON c.id=e.invitation
    WHERE c.operation_key='${key}' AND e.request_id IS NULL`), '0', 'every event carries its request ID');
  assert.equal(sql(`SELECT count(*) FROM organization_audit WHERE organization=${org} AND action='organization.created'`), '1');
  // The link is the invited account's act, not the inviting staff member's.
  assert.equal(sql(`SELECT operation||':'||outcome||':'||staff_subject FROM identity_organization_link_audit WHERE organization=${org}`),
    `link:applied:invited-${key}`);
  assert.equal(sql(`SELECT state FROM customer_invitations WHERE operation_key='${pendingKey}'`), 'pending');

  async function testSetupOwnerReplacement() {
    const switchMode = (id: string, saasMode: boolean) => operator(`/offerings/${id}`, 'PATCH', {
      expectedVersion: Number(sql(`SELECT version FROM offerings WHERE id=${id}`)), saasMode,
    });
    const created = await operator('/offerings', 'POST', { slug: 'replacement', name: 'Replacement', visibility: 'catalog' });
    assert.equal(created.status, 201);
    const replacement = String(asRecord(await created.json()).id);
    const spec = JSON.parse(sql(`SELECT spec FROM offering_revisions WHERE offering=${setupOffering} AND revision=1`)) as object;
    assert.equal((await operator(`/offerings/${replacement}/revisions`, 'POST', { spec })).status, 201);
    assert.equal((await operator(`/offerings/${replacement}/revisions/1/activate`, 'POST', {})).status, 200);
    const owner = () => sql(`SELECT setup_instance FROM organization_onboardings WHERE organization=${org}`);
    const original = owner();
    assert.equal(original, sql(`SELECT id FROM instances WHERE slug='kappa'`));
    // Simulate a historical tombstone with the invited slug available. Normal
    // deletion retains it and is tested separately below.
    sql(`UPDATE instances SET state='deleted',slug='kappa-retired' WHERE id=${original};
      INSERT INTO instances(id,organization,project,offering,revision,slug,state,address)
      SELECT ${fixtureId()},organization,project,${replacement},1,'kappa','ready',address
      FROM instances WHERE id=${original}`);
    const live = sql("SELECT id FROM instances WHERE slug='kappa'");
    assert.equal((await switchMode(replacement, true)).status, 200);
    const replay = async () => {
      const response = await api('/v1/account/customer-setup/start', customer, 'POST');
      assert.equal(response.status, 200);
      assert.equal(asRecord(await response.json()).provisioning, 'ready');
      assert.equal(owner(), live);
      assert.equal(sql(`SELECT count(*) FROM saas_installations WHERE organization=${org}`), '0');
    };
    await replay();
    sql('UPDATE saas_control SET active=NULL');
    assert.equal((await switchMode(replacement, false)).status, 200);
    sql(`UPDATE saas_control SET active='${control[1]}'`);
    await replay();
    assert.equal((await switchMode(setupOffering, true)).status, 200);
    await replay();
  }
  await testSetupOwnerReplacement();

  // Concurrent joins and starts: one organization, link, instance, job and event each.
  const piKey = hex();
  assert.equal((await invite({ operationKey: piKey, name: 'Pi AG', slug: 'pi-ag', email: 'owner@pi.example',
    givenName: 'Pia', familyName: 'Pi' })).status, 200);
  const pi = issuer.accountToken(`invited-${piKey}`, true, {}, 'owner@pi.example', claim(`org-${piKey}`));
  const joins = await Promise.all(Array.from({ length: 6 }, () => api('/v1/account/customer-setup/join', pi, 'POST')));
  assert.deepEqual(joins.map(response => response.status), Array(6).fill(200));
  const piOrg = sql(`SELECT organization FROM customer_invitations WHERE operation_key='${piKey}'`);
  assert.equal(sql(`SELECT count(*) FROM organizations WHERE slug='pi-ag'`), '1');
  assert.equal(sql(`SELECT count(*) FROM identity_organization_links WHERE external_id='org-${piKey}'`), '1');
  assert.equal(sql(`SELECT count(*) FROM organization_memberships WHERE organization=${piOrg}`), '1');
  const starts = await Promise.all(Array.from({ length: 6 }, () => api('/v1/account/customer-setup/start', pi, 'POST')));
  assert.deepEqual(starts.map(response => response.status), Array(6).fill(200));
  assert.equal(sql(`SELECT string_agg(slug,',') FROM instances WHERE organization=${piOrg}`), 'pi-ag');
  assert.equal(sql(`SELECT count(*) FROM instance_jobs j JOIN instances i ON i.id=j.instance WHERE i.organization=${piOrg}`), '1');
  assert.equal(events(piKey), `invite:${staffSubject},invited:${staffSubject},joined:account,started:account`);
  // An owner demoted while the start waits on the organization lock: the start sees the new role and is
  // refused; the join only reports the state; the sign-in works.
  const demotion = holding([`SELECT 1 FROM organizations WHERE id=${piOrg} FOR UPDATE`,
    `UPDATE organization_memberships SET role='member' WHERE organization=${piOrg}`]);
  await demotion.held;
  const racing = api('/v1/account/customer-setup/start', pi, 'POST');
  await waitingOnLock('sandbox_api', 'the start waits on the organization lock');
  const broken = await racing;
  assert.equal(await demotion.exited, 0);
  assert.equal(broken.status, 409);
  assert.equal(asRecord(asRecord(await broken.json()).failure).field, 'onboardingRecovery');
  assert.equal((await api('/v1/account/customer-setup/join', pi, 'POST')).status, 200);
  await signIn(pi);
  // Without a membership the setup shows no organization or instance data.
  const membership = sql(`SELECT principal||','||role FROM organization_memberships WHERE organization=${piOrg}`).split(',');
  sql(`DELETE FROM organization_memberships WHERE organization=${piOrg}`);
  assert.equal((await api('/v1/account/customer-setup', pi)).status, 404, 'no setup without a membership');
  sql(`INSERT INTO organization_memberships(organization,principal,role) VALUES (${piOrg},${membership[0]},'${membership[1]}')`);
  // An archived organization: no setup and no join; the sign-in is never a 409 or 500.
  sql(`UPDATE instances SET state='deleted' WHERE organization=${piOrg}`);
  // Pause archive after taking the organization lock. Setup must not hold
  // the invitation when archive resumes and erases its contact.
  const archive = holding([`SELECT 1 FROM organizations WHERE id=${piOrg} FOR UPDATE`], 2,
    [`UPDATE organizations SET archived_at=clock_timestamp() WHERE id=${piOrg}`]);
  await archive.held;
  const starting = api('/v1/account/customer-setup/start', pi, 'POST');
  await waitingOnLock('sandbox_api', 'setup waits for archive');
  assert.equal(await archive.exited, 0);
  assert.equal((await starting).status, 409);
  // After the join only the link admits the account, so the archive ends its admission.
  assert.equal((await api('/v1/account/customer-setup', pi)).status, 403);
  assert.equal((await api('/v1/account/customer-setup/join', pi, 'POST')).status, 403);
  assert.equal((await callback(pi)).status, 403, 'no sign-in lockout, no admission');
  assert.equal(sql(`SELECT (email IS NULL)::text FROM customer_invitations WHERE operation_key='${piKey}'`), 'true',
    'the archive erases the contact email');
  // The archived organization's invitee is removed on request, never automatically.
  assert.equal(cleanup(piKey), 'started:false:-');
  const archivedRemoval = await operator(`/customer-invitations/${idOf(piKey)}`, 'DELETE');
  assert.equal(archivedRemoval.status, 200);
  assert.deepEqual({ ...asRecord(await archivedRemoval.json()), removed: undefined }, { id: idOf(piKey), state: 'started',
    organizationId: `org-${piKey}`, removed: undefined, cleanupPending: false, failure: null });
  assert.equal(cleanup(piKey), 'started:false:-');
  // Once confirmed, a second request calls nothing; the list shows the removal.
  assert.deepEqual(asRecord(await (await operator(`/customer-invitations/${idOf(piKey)}`, 'DELETE')).json()),
    { id: idOf(piKey), state: 'started', organizationId: null, removed: false, cleanupPending: false, failure: null });
  assert.equal(((await list()).items as Record<string, unknown>[]).find(item => item.id === idOf(piKey))?.providerRemoved, true);
  assert.match(events(piKey), new RegExp(`,cleanup:${staffSubject}:organization_archived,`
    + `(removed:system:org-${piKey},removed:${staffSubject}:absent:org-${piKey}|removed:${staffSubject}:org-${piKey})$`));

  // A detached provider organization no longer admits the account either.
  const etaKey = hex();
  assert.equal((await invite({ operationKey: etaKey, name: 'Eta AG', slug: 'eta-ag', email: 'owner@eta.example',
    givenName: 'Eta', familyName: 'Ag' })).status, 200);
  const eta = issuer.accountToken(`invited-${etaKey}`, true, {}, 'owner@eta.example', claim(`org-${etaKey}`));
  assert.equal((await api('/v1/account/customer-setup/join', eta, 'POST')).status, 200);
  const etaOrg = sql(`SELECT organization FROM customer_invitations WHERE operation_key='${etaKey}'`);
  assert.equal((await api('/v1/account/workspaces', eta)).status, 200);
  const binding = await operator(`/identity-organizations/${etaOrg}`);
  assert.equal(binding.status, 200);
  const detached = await fetch(`http://${operatorAddress}/v1/operator/identity-organizations/${etaOrg}`, {
    method: 'DELETE', headers: { authorization: `Bearer ${staff}`, 'if-match': binding.headers.get('etag') ?? '' } });
  assert.equal(detached.status, 204);
  for (const [path, method] of [['/v1/account/customer-setup', 'GET'], ['/v1/account/customer-setup/join', 'POST'],
    ['/v1/account/customer-setup/start', 'POST'], ['/v1/account/workspaces', 'GET']] as const) {
    assert.equal((await api(path, eta, method)).status, 403, `detached: ${path}`);
  }
  // The identity plugin manages an invitation's provider organization and refuses EnsureOrganization
  // for invitation keys: Core never provisions such a link again (staff link it by external ID).
  const reprovision = await fetch(`http://${operatorAddress}/v1/operator/identity-organizations/${etaOrg}`, {
    method: 'PUT', body: JSON.stringify({ mode: 'provision' }), headers: { authorization: `Bearer ${staff}`,
      'content-type': 'application/json', 'if-match': (await operator(`/identity-organizations/${etaOrg}`)).headers.get('etag') ?? '' } });
  assert.equal(reprovision.status, 409);
  assert.match(JSON.stringify(await reprovision.json()), /customer invitation/);
  assert.equal(sql(`SELECT state||':'||provisioning_key FROM identity_organization_links WHERE organization=${etaOrg}`),
    `detached:organization-invite-customer-${etaKey}`);

  // The invited slug is never replaced by an `i<id>` one, a deleting instance blocks the start,
  // and a deleted instance is no setup.
  const phiKey = hex();
  assert.equal((await invite({ operationKey: phiKey, name: 'Phi AG', slug: 'phi-ag', email: 'owner@phi.example',
    givenName: 'Phi', familyName: 'Ag' })).status, 200);
  const phi = issuer.accountToken(`invited-${phiKey}`, true, {}, 'owner@phi.example', claim(`org-${phiKey}`));
  assert.equal((await api('/v1/account/customer-setup/join', phi, 'POST')).status, 200);
  const phiOrg = sql(`SELECT organization FROM customer_invitations WHERE operation_key='${phiKey}'`);
  const startField = async (status: number) => {
    const response = await api('/v1/account/customer-setup/start', phi, 'POST');
    assert.equal(response.status, status);
    return asRecord(asRecord(await response.json()).failure).field;
  };
  sql(`INSERT INTO instance_reserved_slugs VALUES ('phi-ag')`);
  assert.equal(await startField(409), 'slug');
  assert.equal(sql(`SELECT count(*) FROM instances WHERE organization=${phiOrg}`), '0', 'no i<id> fallback');
  const phiPage = await (await signIn(phi))('/account/customer-setup/start', 'POST');
  assert.equal(phiPage.status, 409);
  assert.match(await phiPage.text(), /reservierte Adresse dieser Einladung ist nicht mehr frei/);
  sql(`DELETE FROM instance_reserved_slugs WHERE slug='phi-ag'`);
  async function testUnrelatedInstanceDoesNotSatisfySetup() {
    const project = sql(`SELECT project FROM organization_onboardings WHERE organization=${phiOrg}`);
    assert.equal((await ctx.createInstance(phiOrg, phi, project, 'phi-private')).status, 201);
    sql(`UPDATE instances SET state='ready' WHERE organization=${phiOrg}`);
    const response = await api('/v1/account/customer-setup/start', phi, 'POST');
    assert.equal(response.status, 200);
    assert.equal(asRecord(await response.json()).provisioning, 'provisioning');
    assert.equal(sql(`SELECT x.slug FROM instances x JOIN organization_onboardings r ON r.setup_instance=x.id
      WHERE r.organization=${phiOrg}`), 'phi-ag');
    assert.equal(sql(`SELECT count(*) FROM instances WHERE organization=${phiOrg}`), '2');
  }
  await testUnrelatedInstanceDoesNotSatisfySetup();
  // A started replay checks the instance: deleting blocks, a deleted one is no setup.
  sql(`UPDATE instances SET state='deleting', delete_after=clock_timestamp() WHERE organization=${phiOrg}`);
  assert.equal(await startField(409), 'instanceDeleting');
  sql(`UPDATE instances SET state='deleted' WHERE organization=${phiOrg}`);
  assert.equal(await startField(409), 'slug', 'a deleted instance is no setup and keeps its slug');
  assert.equal(sql(`SELECT state FROM customer_invitations WHERE operation_key='${phiKey}'`), 'started');
  assert.equal(events(phiKey), [`invite:${staffSubject}`, `invited:${staffSubject}`, 'joined:account',
    'rejected:account:start_slug_unavailable', 'started:account', 'rejected:account:start_instance_deleting',
    'rejected:account:start_slug_unavailable'].join(','));

  // An invited account that registered its own organization first: the join is refused and recorded,
  // the sign-in works, and that registration was provisioned as usual.
  const muKey = hex();
  assert.equal((await invite({ operationKey: muKey, name: 'Mu KG', slug: 'mu-kg', email: 'owner@mu.example',
    givenName: 'Mu', familyName: 'Kay' })).status, 200);
  const self = await ctx.onboard(`invited-${muKey}`, 'mu-self');
  assert.equal(sql(`SELECT count(*) FROM instances WHERE organization=${self.org}`), '1', 'registration onboarding still provisions');
  const mu = issuer.accountToken(`invited-${muKey}`, true, {}, 'owner@mu.example', claim(`org-${muKey}`));
  await signIn(mu);
  assert.equal(sql(`SELECT state FROM customer_invitations WHERE operation_key='${muKey}'`), 'invited');
  assert.equal(events(muKey), `invite:${staffSubject},invited:${staffSubject},rejected:account:account_onboarded_another_organization`);
  assert.equal(sql(`SELECT count(*) FROM organizations WHERE slug='mu-kg'`), '0');

  // A provider organization linked elsewhere is never joined (409 and an event, not a 500).
  const xiKey = hex();
  assert.equal((await invite({ operationKey: xiKey, name: 'Xi SE', slug: 'xi-se', email: 'owner@xi.example',
    givenName: 'Xi', familyName: 'Se' })).status, 200);
  const xiRequest = hex();
  const linking = holding([
    `SELECT * FROM begin_identity_organization_binding(${other.org},0,'fixture-identity','${issuer.origin}',
      'link','org-${xiKey}','${hex()}','${xiRequest}','staff','tester')`,
    `SELECT finish_identity_organization_binding(${other.org},'${xiRequest}','applied','org-${xiKey}','Xi')`,
  ]);
  await linking.held;
  const xi = issuer.accountToken(`invited-${xiKey}`, true, {}, 'owner@xi.example', claim(`org-${xiKey}`));
  const joiningXi = api('/v1/account/customer-setup/join', xi, 'POST');
  await waitingOnLock('sandbox_api', 'join waits for operator link');
  assert.equal((await joiningXi).status, 409);
  assert.equal(await linking.exited, 0);
  assert.match(events(xiKey), /rejected:account:provider_organization_linked_elsewhere/);
  assert.equal(sql(`SELECT count(*) FROM identities WHERE subject='invited-${xiKey}'`), '0', 'the refused join rolled back');
  // Without any organization the account gets the regular "not yet released" page, never a 409.
  const unreleased = await callback(xi);
  assert.equal(unreleased.status, 403);
  assert.match(await unreleased.text(), /Konto noch nicht freigegeben/);
  sql(`DELETE FROM identity_organization_links WHERE organization=${other.org}`);
  assert.match(events(xiKey), /rejected:account:provider_organization_linked_elsewhere/);

  // Revoke: before the join only; the slug is free, the contact data erased, the invited
  // account removed through the plugin (its removal guard checked first), the account no longer admitted.
  const omicronKey = hex();
  assert.equal((await invite({ operationKey: omicronKey, name: 'Omikron GmbH', slug: 'omikron', email: 'owner@omikron.example',
    givenName: 'Oma', familyName: 'Mikron' })).status, 200);
  const omicron = issuer.accountToken(`invited-${omicronKey}`, true, {}, 'owner@omikron.example', claim(`org-${omicronKey}`));
  assert.equal((await api('/v1/account/customer-setup', omicron)).status, 200);
  const revoked = await operator(`/customer-invitations/${idOf(omicronKey)}`, 'DELETE');
  assert.equal(revoked.status, 200);
  // The sweep (every second here) may remove it first; either way the removal is confirmed.
  const revokedBody = asRecord(await revoked.json());
  assert.deepEqual({ ...revokedBody, removed: undefined }, { id: idOf(omicronKey), state: 'revoked', organizationId: `org-${omicronKey}`,
    removed: undefined, cleanupPending: false, failure: null });
  // A confirmed removal is not repeated: no provider call, no event.
  const confirmedEvents = events(omicronKey);
  const replayedRevoke = await operator(`/customer-invitations/${idOf(omicronKey)}`, 'DELETE');
  assert.equal(replayedRevoke.status, 200, 'revoke replays');
  assert.deepEqual(asRecord(await replayedRevoke.json()), { id: idOf(omicronKey), state: 'revoked', organizationId: null,
    removed: false, cleanupPending: false, failure: null });
  assert.equal(events(omicronKey), confirmedEvents);
  const omicronRow = await row(omicronKey);
  assert.deepEqual([omicronRow?.providerCleanup, omicronRow?.providerRemoved], [false, true]);
  assert.equal((await api('/v1/account/customer-setup', omicron)).status, 403);
  assert.equal(sql(`SELECT state||':'||(email IS NULL AND given_name IS NULL AND family_name IS NULL) FROM customer_invitations
    WHERE operation_key='${omicronKey}'`), 'revoked:true');
  assert.match(events(omicronKey), new RegExp(`^invite:${staffSubject},invited:${staffSubject},revoked:${staffSubject},`
    + `(removed:system:org-${omicronKey},removed:${staffSubject}:absent:org-${omicronKey}|removed:${staffSubject}:org-${omicronKey})$`));
  assert.equal((await invite({ operationKey: omicronKey, name: 'Omikron GmbH', slug: 'omikron', email: 'owner@omikron.example',
    givenName: 'Oma', familyName: 'Mikron' })).status, 409, 'a revoked key stays closed');
  assert.match(events(omicronKey), /,rejected:[^,]+:operation_key_closed$/);
  assert.equal((await invite({ operationKey: hex(), name: 'Omikron GmbH', slug: 'omikron', email: 'new@omikron.example',
    givenName: 'Oma', familyName: 'Mikron' })).status, 200, 'the slug is free again');

  // A lapsed claim without a provider ID never authorizes removal by key alone.
  sql(`UPDATE customer_invitations SET inviting_since=clock_timestamp()-interval '3 minutes', inviting_request='${hex()}'
    WHERE operation_key='${pendingKey}'`);
  const lapsed = await operator(`/customer-invitations/${idOf(pendingKey)}`, 'DELETE');
  assert.equal(lapsed.status, 202, 'pending invitations are revoked too; the lapsed call may have created the organization');
  assert.deepEqual(asRecord(await lapsed.json()), { id: idOf(pendingKey), state: 'revoked', organizationId: null,
    removed: false, cleanupPending: true, failure: 'provider_id_unknown' });
  await staysOpen(pendingKey);
  assert.doesNotMatch(events(pendingKey), /,removed:/);

  const reconcile = (key: string, token = staff) => operator(`/customer-invitations/${idOf(key)}/reconcile`, 'POST', undefined, token);
  const unknown = await row(pendingKey);
  assert.deepEqual([unknown?.cleanupHold, unknown?.holdReason], [true, 'provider_id_unknown']);
  assert.equal((await reconcile(pendingKey, other.token)).status, 401);
  assert.equal((await reconcile(key)).status, 409, 'known organization');
  const reconciled = await reconcile(pendingKey);
  assert.equal(reconciled.status, 204);
  assert.equal(cleanup(pendingKey), 'revoked:false:-');
  assert.equal((await row(pendingKey))?.providerRemoved, false);
  assert.equal(sql(`SELECT staff_subject,request_id,detail FROM customer_invitation_events
    WHERE invitation=${idOf(pendingKey)} AND action='reconciled'`),
    `${staffSubject}|${reconciled.headers.get('x-request-id')}|provider_id_unknown`);
  assert.equal((await reconcile(pendingKey)).status, 409);

  // A provider conflict without an ID also requires reconciliation.
  const conflictKey = hex();
  assert.equal((await invite({ operationKey: conflictKey, name: 'Konflikt AG', slug: 'konflikt',
    email: 'conflict-lagging-owner@konflikt.example', givenName: 'Kon', familyName: 'Flikt' })).status, 409, 'provider conflict');
  assert.equal(sql(`SELECT state||':'||coalesce(external_id,'-')||':'||(inviting_since IS NULL) FROM customer_invitations
    WHERE operation_key='${conflictKey}'`), 'pending:-:true');
  const conflicted = await operator(`/customer-invitations/${idOf(conflictKey)}`, 'DELETE');
  assert.equal(conflicted.status, 202);
  await staysOpen(conflictKey);
  assert.equal(asRecord(await conflicted.json()).failure, 'provider_id_unknown');
  assert.doesNotMatch(events(conflictKey), /,removed:/);

  // A late success supplies the provider reference; only then can cleanup begin.
  const lateKey = hex();
  const lateInvite = invite({ operationKey: lateKey, name: 'Spät AG', slug: 'spaet-ag', email: 'slow-lagging-owner@spaet.example',
    givenName: 'Sp', familyName: 'Ät' });
  await until('slow invitation pending', () => idOf(lateKey) !== '');
  assert.equal((await operator(`/customer-invitations/${idOf(lateKey)}`, 'DELETE')).status, 202);
  assert.equal((await lateInvite).status, 409, 'the late provider result is refused');
  assert.equal(sql(`SELECT state||':'||provider_cleanup||':'||external_id||':'||(cleanup_recheck_at>clock_timestamp()+interval '4 minutes')
    FROM customer_invitations WHERE operation_key='${lateKey}'`), `revoked:true:org-${lateKey}:true`);
  await staysOpen(lateKey);
  due(lateKey);
  await until('recheck removes the late invitee', () => cleanup(lateKey) === 'revoked:false:-');
  assert.match(events(lateKey), new RegExp(`,revoked:${staffSubject},remove_failed:${staffSubject}:provider_call_running,`
    + `rejected:${staffSubject}:provider_result_after_close,removed:[^,]+:absent:org-${lateKey},removed:system:org-${lateKey}$`));

  // The committed claim reads the confirmation given while the invite was running.
  const lateVerifiedKey = hex();
  const lateVerifiedInvite = invite({ operationKey: lateVerifiedKey, name: 'Spät Vau AG', slug: 'spaet-vau',
    email: 'slow-verified-owner@spaet-vau.example', givenName: 'Sp', familyName: 'Vau' });
  await until('slow invitation pending', () => idOf(lateVerifiedKey) !== '');
  assert.equal((await operator(`/customer-invitations/${idOf(lateVerifiedKey)}`, 'DELETE')).status, 202);
  assert.equal((await operator(`/customer-invitations/${idOf(lateVerifiedKey)}?confirm=verified-account`, 'DELETE')).status, 202);
  assert.equal((await lateVerifiedInvite).status, 409);
  await until('late removal uses stored confirmation', () => cleanup(lateVerifiedKey) === 'revoked:false:-');
  assert.match(events(lateVerifiedKey), new RegExp(`,revoked:${staffSubject},remove_failed:${staffSubject}:provider_call_running,`
    + `cleanup:${staffSubject}:verified_account_confirmed,remove_failed:${staffSubject}:provider_call_running,`
    + `rejected:${staffSubject}:provider_result_after_close,removed:[^,]+:org-${lateVerifiedKey}$`));

  // Revoke while the provider call runs defers removal until the result is known.
  const upsilonKey = hex();
  const upsilonInvite = invite({ operationKey: upsilonKey, name: 'Ypsilon AG', slug: 'ypsilon', email: 'slow-owner@ypsilon.example',
    givenName: 'Yps', familyName: 'Ilon' });
  await until('slow invitation pending', () => idOf(upsilonKey) !== '');
  // Attempts are serialized: a retry while the call runs starts no second provider call.
  assert.equal((await invite({ operationKey: upsilonKey, name: 'Ypsilon AG', slug: 'ypsilon', email: 'slow-owner@ypsilon.example',
    givenName: 'Yps', familyName: 'Ilon' })).status, 409, 'busy');
  const early = await operator(`/customer-invitations/${idOf(upsilonKey)}`, 'DELETE');
  assert.equal(early.status, 202);
  assert.deepEqual(asRecord(await early.json()), { id: idOf(upsilonKey), state: 'revoked', organizationId: null,
    removed: false, cleanupPending: true, failure: 'provider_call_running' });
  assert.equal((await row(upsilonKey))?.providerCleanup, true);
  assert.equal((await upsilonInvite).status, 409, 'the late provider result is refused');
  assert.equal(sql(`SELECT state||':'||provider_cleanup||':'||(inviting_since IS NULL)||':'||external_id FROM customer_invitations
    WHERE operation_key='${upsilonKey}'`), `revoked:false:true:org-${upsilonKey}`);
  assert.match(events(upsilonKey), new RegExp(`^invite:${staffSubject},rejected:${staffSubject}:provider_call_running,`
    + `revoked:${staffSubject},remove_failed:${staffSubject}:provider_call_running,rejected:${staffSubject}:provider_result_after_close,`
    + `.*removed:[^,]+:org-${upsilonKey}`));
  // A repeated revoke finds nothing left to remove.
  assert.deepEqual(asRecord(await (await operator(`/customer-invitations/${idOf(upsilonKey)}`, 'DELETE')).json()),
    { id: idOf(upsilonKey), state: 'revoked', organizationId: null, removed: false, cleanupPending: false, failure: null });

  // A timeout may leave an invitee behind. Claim expiry alone cannot identify it.
  const chiKey = hex();
  const chi = { operationKey: chiKey, name: 'Chi AG', slug: 'chi-ag', email: 'uncertain-owner@chi.example', givenName: 'Chi', familyName: 'Ag' };
  assert.equal((await invite(chi)).status, 502, 'outcome unknown');
  assert.equal(sql(`SELECT (inviting_since IS NOT NULL)::text FROM customer_invitations WHERE operation_key='${chiKey}'`), 'true');
  assert.equal((await invite(chi)).status, 409, 'busy while the call may still run');
  const chiRevoked = await operator(`/customer-invitations/${idOf(chiKey)}`, 'DELETE');
  assert.equal(chiRevoked.status, 202, 'no removal is final while the call may still create the invitee');
  assert.equal((await reconcile(chiKey)).status, 409, 'active invitation call');
  assert.equal(cleanup(chiKey), 'revoked:true:-');
  sql(`UPDATE customer_invitations SET inviting_since=clock_timestamp()-interval '3 minutes' WHERE operation_key='${chiKey}'`);
  await staysOpen(chiKey);
  assert.doesNotMatch(events(chiKey), /,removed:/);
  assert.equal(asRecord(await chiRevoked.json()).failure, 'provider_call_running');

  // A provider that does not see the invitee yet: the recheck finds and removes it. The
  // invitation email is stored lower-case.
  const lagKey = hex();
  assert.equal((await invite({ operationKey: lagKey, name: 'Lag AG', slug: 'lag-ag', email: 'Lagging-Owner@Lag.Example',
    givenName: 'La', familyName: 'Ag' })).status, 200);
  assert.equal(sql(`SELECT email FROM customer_invitations WHERE operation_key='${lagKey}'`), 'lagging-owner@lag.example');
  // (The sweep runs every second here and may take a removal attempt before the staff call.)
  assert.equal((await operator(`/customer-invitations/${idOf(lagKey)}`, 'DELETE')).status, 202);
  due(lagKey);
  await until('lagging removal confirmed', () => cleanup(lagKey) === 'revoked:false:-');
  assert.match(events(lagKey), new RegExp(`removed:[^,]+:absent:org-${lagKey},removed:system:org-${lagKey}$`));

  // An uncertain removal (ABORTED: it may have happened) and an unavailable read (nothing written)
  // back off (1, 2, 4 … minutes, at most an hour); the sweep retries when due, and the "nothing there"
  // after the uncertain removal still waits for its recheck.
  const stuckKey = hex();
  assert.equal((await invite({ operationKey: stuckKey, name: 'Stuck AG', slug: 'stuck-ag', email: 'stuck-owner@stuck.example',
    givenName: 'St', familyName: 'Uck' })).status, 200);
  const stuck = await operator(`/customer-invitations/${idOf(stuckKey)}`, 'DELETE');
  assert.equal(stuck.status, 202);
  assert.match(String(asRecord(await stuck.json()).failure), /^(uncertain|unavailable)$/);
  const backoff = () => sql(`SELECT cleanup_attempts||':'||(next_cleanup_at-clock_timestamp() BETWEEN
    interval '1 minute'*2^(cleanup_attempts-1)-interval '20 seconds' AND interval '1 minute'*2^(cleanup_attempts-1))
    FROM customer_invitations WHERE operation_key='${stuckKey}'`);
  if (backoff().startsWith('1:')) {
    assert.equal(backoff(), '1:true');
    due(stuckKey);
    await until('second removal attempt', () => backoff().startsWith('2:'));
  }
  assert.equal(backoff(), '2:true');
  assert.equal(sql(`SELECT removing_since IS NULL FROM customer_invitations WHERE operation_key='${stuckKey}'`), 't');
  const backedOff = events(stuckKey);
  await pause();
  assert.equal(events(stuckKey), backedOff, 'no retry before it is due');
  due(stuckKey);
  await until('nothing there after the uncertain removal', () => sql(`SELECT (cleanup_recheck_at IS NOT NULL)::text
    FROM customer_invitations WHERE operation_key='${stuckKey}'`) === 'true');
  await staysOpen(stuckKey);
  due(stuckKey);
  await until('recheck confirms the removal', () => cleanup(stuckKey) === 'revoked:false:-');
  assert.equal(sql(`SELECT cleanup_attempts||':'||(next_cleanup_at IS NULL) FROM customer_invitations
    WHERE operation_key='${stuckKey}'`), '0:true');
  assert.match(events(stuckKey), new RegExp(`revoked:${staffSubject},remove_failed:[^,]+:provider_uncertain,`
    + `remove_failed:[^,]+:provider_unavailable,removed:system:absent:org-${stuckKey},removed:system:absent:org-${stuckKey}$`));

  // A verified invitee is never removed automatically: Core revokes, the plugin refuses without
  // writing, the cleanup is held with a code, and only a deliberate staff confirmation lifts it. The
  // confirmation is audited and stays until the removal succeeds.
  const verifiedKey = hex();
  assert.equal((await invite({ operationKey: verifiedKey, name: 'Vau AG', slug: 'vau-ag', email: 'verified-owner@vau.example',
    givenName: 'Va', familyName: 'U' })).status, 200);
  const refusedRevoke = await operator(`/customer-invitations/${idOf(verifiedKey)}`, 'DELETE');
  assert.equal(refusedRevoke.status, 202);
  assert.deepEqual(asRecord(await refusedRevoke.json()), { id: idOf(verifiedKey), state: 'revoked',
    organizationId: null, removed: false, cleanupPending: true, failure: 'verified_account', code: 'accountVerified' });
  assert.equal(cleanup(verifiedKey), 'revoked:true:verified_account');
  const held = await row(verifiedKey);
  assert.deepEqual([held?.cleanupHold, held?.holdReason, held?.cleanupConfirmed], [true, 'verified_account', false]);
  const again = await operator(`/customer-invitations/${idOf(verifiedKey)}`, 'DELETE');
  assert.equal(again.status, 202, 'still verified');
  assert.equal(asRecord(await again.json()).code, 'accountVerified');
  assert.equal(sql(`SELECT repeats,last_request_id FROM customer_invitation_events
    WHERE invitation=${idOf(verifiedKey)} AND detail='verified_account'`), `2|${again.headers.get('x-request-id')}`);
  assert.equal((await operator(`/customer-invitations/${idOf(verifiedKey)}?confirm=other`, 'DELETE')).status, 400);
  // Recorded even when the removal cannot run now (here: another identity provider).
  sql(`UPDATE customer_invitations SET provider_instance='previous-identity' WHERE operation_key='${verifiedKey}'`);
  const deliberate = await operator(`/customer-invitations/${idOf(verifiedKey)}?confirm=verified-account`, 'DELETE');
  assert.equal(deliberate.status, 202);
  assert.equal(asRecord(await deliberate.json()).failure, 'provider_changed');
  assert.equal(sql(`SELECT coalesce(cleanup_hold,'-')||':'||cleanup_confirmed FROM customer_invitations
    WHERE operation_key='${verifiedKey}'`), '-:true');
  sql(`UPDATE customer_invitations SET provider_instance='fixture-identity' WHERE operation_key='${verifiedKey}'`);
  await until('the sweep removes it with the stored confirmation', () => cleanup(verifiedKey) === 'revoked:false:-');
  assert.equal(sql(`SELECT cleanup_confirmed::text FROM customer_invitations WHERE operation_key='${verifiedKey}'`), 'false');
  assert.match(events(verifiedKey), new RegExp(`^invite:${staffSubject},invited:${staffSubject},revoked:${staffSubject},`
    + `remove_failed:[^,]+:verified_account,cleanup:${staffSubject}:verified_account_confirmed,`
    + `remove_failed:${staffSubject}:provider_changed,removed:system:org-${verifiedKey}$`));

  // Another account in the organization: refused also with a staff confirmation (none is recorded),
  // held until resolved manually at the provider, then removed on a staff retry.
  writeFileSync(resolve(fixtureControl, 'foreign-accounts'), '');
  const foreignKey = hex();
  assert.equal((await invite({ operationKey: foreignKey, name: 'Fremd AG', slug: 'fremd-ag', email: 'foreign-owner@fremd.example',
    givenName: 'Fr', familyName: 'Emd' })).status, 200);
  for (const query of ['', '?confirm=verified-account']) {
    const refused = await operator(`/customer-invitations/${idOf(foreignKey)}${query}`, 'DELETE');
    assert.equal(refused.status, 202, query);
    assert.deepEqual([asRecord(await refused.json()).code, cleanup(foreignKey)], ['foreignAccount', 'revoked:true:foreign_account']);
  }
  assert.equal(sql(`SELECT cleanup_confirmed::text FROM customer_invitations WHERE operation_key='${foreignKey}'`), 'false');
  await staysOpen(foreignKey, 'revoked:true:foreign_account');
  rmSync(resolve(fixtureControl, 'foreign-accounts'));
  const resolvedForeign = await operator(`/customer-invitations/${idOf(foreignKey)}`, 'DELETE');
  assert.equal(resolvedForeign.status, 200);
  assert.equal(cleanup(foreignKey), 'revoked:false:-');
  assert.match(events(foreignKey), new RegExp(`,revoked:${staffSubject},remove_failed:[^,]+:foreign_account,`
    + `removed:${staffSubject}:org-${foreignKey}$`));

  // An identity plugin without the removal guard (an older version) is never asked to remove: the
  // cleanup is held and staff retry after the upgrade.
  writeFileSync(resolve(fixtureControl, 'unguarded'), '');
  const altKey = hex();
  assert.equal((await invite({ operationKey: altKey, name: 'Alt AG', slug: 'alt-ag', email: 'owner@alt.example',
    givenName: 'Al', familyName: 'T' })).status, 200);
  const unguarded = await operator(`/customer-invitations/${idOf(altKey)}`, 'DELETE');
  assert.equal(unguarded.status, 202);
  assert.equal(asRecord(await unguarded.json()).code, 'removalUnguarded');
  assert.equal(cleanup(altKey), 'revoked:true:removal_unguarded');
  await staysOpen(altKey, 'revoked:true:removal_unguarded');
  rmSync(resolve(fixtureControl, 'unguarded'));
  assert.equal((await operator(`/customer-invitations/${idOf(altKey)}`, 'DELETE')).status, 200);
  assert.match(events(altKey), new RegExp(`,revoked:${staffSubject},remove_failed:[^,]+:removal_unguarded,`
    + `removed:${staffSubject}:org-${altKey}$`));

  // A link to another live Core organization blocks invitee removal.
  const linkedKey = hex();
  assert.equal((await invite({ operationKey: linkedKey, name: 'Tau AG', slug: 'tau-ag', email: 'owner@tau.example',
    givenName: 'Ta', familyName: 'U' })).status, 200);
  sql(`INSERT INTO identity_organization_links(organization,provider_instance,issuer,revision,provisioning_key,provisioning_name,
    external_id,external_name,state,request_id) SELECT ${other.org},provider_instance,issuer,1,'${hex()}','Tau',external_id,'Tau','linked','${hex()}'
    FROM customer_invitations WHERE operation_key='${linkedKey}'`);
  const linked = await operator(`/customer-invitations/${idOf(linkedKey)}`, 'DELETE');
  assert.equal(linked.status, 202);
  assert.equal(asRecord(await linked.json()).failure, 'linked_elsewhere');
  await staysOpen(linkedKey);
  sql(`DELETE FROM identity_organization_links WHERE organization=${other.org}`);
  await until('the sweep removes it once the link is gone', () => cleanup(linkedKey) === 'revoked:false:-');
  assert.match(events(linkedKey), new RegExp(`,revoked:${staffSubject},remove_failed:${staffSubject}:linked_elsewhere,`
    + `removed:system:org-${linkedKey}$`));

  // Removal is bound to the inviting provider: under another one the cleanup stays pending.
  const psiKey = hex();
  assert.equal((await invite({ operationKey: psiKey, name: 'Psi AG', slug: 'psi-ag', email: 'owner@psi.example',
    givenName: 'Psi', familyName: 'Ag' })).status, 200);
  sql(`UPDATE customer_invitations SET provider_instance='previous-identity' WHERE operation_key='${psiKey}'`);
  const moved = await operator(`/customer-invitations/${idOf(psiKey)}`, 'DELETE');
  assert.equal(moved.status, 202);
  assert.equal(asRecord(await moved.json()).failure, 'provider_changed');
  assert.equal(cleanup(psiKey), 'revoked:true:-');
  assert.match(events(psiKey), new RegExp(`revoked:${staffSubject},remove_failed:${staffSubject}:provider_changed$`));

  // Expiry: an unjoined invitation ends after 30 days, frees its slug and erases its contact data.
  const sigmaKey = hex();
  assert.equal((await invite({ operationKey: sigmaKey, name: 'Sigma AG', slug: 'sigma', email: 'owner@sigma.example',
    givenName: 'Sig', familyName: 'Ma' })).status, 200);
  sql(`UPDATE customer_invitations SET expires_at=clock_timestamp()-interval '1 second' WHERE operation_key='${sigmaKey}'`);
  const sigma = issuer.accountToken(`invited-${sigmaKey}`, true, {}, 'owner@sigma.example', claim(`org-${sigmaKey}`));
  assert.equal((await api('/v1/account/customer-setup', sigma)).status, 403);
  assert.equal(sql(`SELECT instance_slug_allowed('sigma')`), 't', 'an expired slug is free');
  // The periodic sweep of config-serve erases the contact data without any list call and removes
  // the invited account.
  await until('expiry sweep', () => cleanup(sigmaKey) === 'expired:false:-');
  assert.equal(sql(`SELECT (email IS NULL AND given_name IS NULL AND family_name IS NULL)::text FROM customer_invitations
    WHERE operation_key='${sigmaKey}'`), 'true');
  assert.match(events(sigmaKey), new RegExp(`,expired:system,removed:system:org-${sigmaKey}$`));
  assert.match(sql(`SELECT e.request_id FROM customer_invitation_events e JOIN customer_invitations c ON c.id=e.invitation
    WHERE c.operation_key='${sigmaKey}' AND e.action='expired'`), /^[0-9a-f]{32}$/, 'sweep request ID');

  // Two real psql sessions: leave the first finish uncommitted while the
  // second reaches the same organization or account. Neither may roll back.
  const beginRace = (key: string, slug: string, origin = issuer.origin) => sql(`SET cloud.candidate_id='${fixtureId()}'; SELECT status FROM operator_begin_customer_invitation(
    '${key}','Race','${slug}','owner@race.example','Race','Ag','fixture-identity','${origin}','${key}','staff','tester')`);
  const finishRace = (key: string, org: string, subject: string) => `SELECT operator_finish_customer_invitation(
    '${key}','${org}','${subject}','${key}','staff','tester',NULL)`;
  for (const duplicate of ['org', 'subject']) {
    const winner = hex(), loser = hex();
    assert.equal(beginRace(winner, `winner-${duplicate}`), 'pending');
    assert.equal(beginRace(loser, `loser-${duplicate}`), 'pending');
    const first = holding([finishRace(winner, winner, winner)], 2);
    await first.held;
    const external = duplicate === 'subject' ? loser : winner;
    assert.equal(sql(finishRace(loser, external, duplicate === 'subject' ? winner : loser)), 'conflict');
    assert.equal(await first.exited, 0);
    assert.equal(sql(`SELECT state,external_id,conflict_external_id FROM customer_invitations
      WHERE operation_key IN ('${winner}','${loser}') ORDER BY id`), `invited|${winner}|\npending||${external}`);
    if (duplicate !== 'subject') {
      const refused = await operator(`/customer-invitations/${idOf(loser)}?confirm=verified-account`, 'DELETE');
      assert.equal(asRecord(await refused.json()).failure, 'linked_elsewhere');
      assert.equal((await row(loser))?.holdReason, 'linked_elsewhere');
    } else {
      assert.equal(beginRace(loser, 'loser-subject'), 'pending');
      assert.equal(sql(finishRace(loser, 'clean-org', 'clean-account')), 'invited');
      assert.equal(sql(`SELECT conflict_external_id IS NULL FROM customer_invitations WHERE operation_key='${loser}'`), 't');
    }
  }

  // Revoke between begin and a conflicting finish. Even confirmation cannot
  // remove by provisioning key before we know which organization it denotes.
  const racingKey = hex();
  assert.equal(beginRace(racingKey, 'racing-invite'), 'pending');
  const deferred = await operator(`/customer-invitations/${idOf(racingKey)}?confirm=verified-account`, 'DELETE');
  assert.equal(asRecord(await deferred.json()).failure, 'provider_call_running');
  assert.equal(sql(finishRace(racingKey, 'clean-org', 'different-account')), 'closed');
  await staysOpen(racingKey);
  assert.equal((await row(racingKey))?.holdReason, 'linked_elsewhere');
  assert.doesNotMatch(events(racingKey), /,removed:/);

  assert.equal(sql(`BEGIN; ${finishRace(racingKey, 'late-clean', 'late-owner')};
    SELECT external_id,conflict_external_id IS NULL FROM customer_invitations WHERE operation_key='${racingKey}'; ROLLBACK`),
    'revoked\nlate-clean|t');

  // Three sessions. An unrelated row expires under lock. Neither a join
  // crossing expiry nor a revoke should try to expire that row.
  const unrelated = hex(), joining = hex(), revoking = hex();
  for (const k of [unrelated, joining, revoking]) {
    assert.equal(beginRace(k, `lock-${k}`), 'pending');
    assert.equal(sql(finishRace(k, k, k)), 'invited');
  }
  sql(`UPDATE customer_invitations SET expires_at=clock_timestamp()+interval '2 seconds' WHERE operation_key='${unrelated}'`);
  const locked = holding([`SELECT id FROM customer_invitations WHERE operation_key='${unrelated}' FOR UPDATE`], 6);
  await locked.held;
  await until('unrelated row expired', () => sql(`SELECT expires_at<=clock_timestamp() FROM customer_invitations
    WHERE operation_key='${unrelated}'`) === 't');
  const join = holding(["SET LOCAL lock_timeout='500ms'", `SET LOCAL cloud.issuer='${issuer.origin}'`,
    `SET LOCAL cloud.subject='${joining}'`,
    `UPDATE customer_invitations SET expires_at=now() WHERE operation_key='${joining}'`,
    `SELECT * FROM join_customer_invitation(1,2,3,4,'owner@race.example','${joining}','${hex()}')`], 2);
  await join.held;
  assert.equal(sql(`BEGIN; SET LOCAL lock_timeout='500ms';
    SELECT status FROM operator_revoke_customer_invitation(${idOf(revoking)},'${hex()}','staff','tester',
      'fixture-identity','${issuer.origin}',false); COMMIT`), 'revoked');
  assert.equal(await join.exited, 0);
  assert.equal(sql(`SELECT state FROM customer_invitations WHERE operation_key='${joining}'`), 'expired');
  assert.equal(await locked.exited, 0);

  // The actual sweep has already selected both rows when its first claim
  // blocks. Pending cleanup fences the second even before its first claim.
  const front = hex(), behind = hex();
  for (const [operationKey, slug] of [[front, 'batch-front'], [behind, 'batch-behind']] as const) {
    assert.equal((await invite({ operationKey, slug, name: 'Batch AG', email: `${slug}@batch.example`,
      givenName: 'Batch', familyName: 'Ag' })).status, 200);
  }
  const paused = holding([`SELECT lock_customer_organization('${issuer.origin}','org-${front}')`], 5);
  await paused.held;
  sql([front, behind].map(k => `SELECT * FROM operator_revoke_customer_invitation(
    ${idOf(k)},'${hex()}','staff','tester','fixture-identity','${issuer.origin}',false)`).join(';'));
  await waitingOnLock('sandbox_instances_config', 'first sweep claim waits');
  assert.throws(() => sql(`INSERT INTO identity_organization_links(organization,provider_instance,issuer,revision,provisioning_key,
    external_id,external_name,state,request_id) VALUES (${other.org},'fixture-identity','${issuer.origin}',1,
      '${hex()}','org-${behind}','Batch','linked','${hex()}')`), Error);
  assert.equal(await paused.exited, 0);
  await until('first batch removal', () => cleanup(front) === 'revoked:false:-');
  await until('second batch removal', () => cleanup(behind) === 'revoked:false:-');
  assert.ok(events(behind).endsWith(`removed:system:org-${behind}`));

  // A committed lease excludes both another remover and a link writer.
  // Expiry permits takeover but a delayed first result cannot release it.
  const linkSql = (external: string) => {
    const request = hex();
    return `SELECT status FROM begin_identity_organization_binding(${other.org},0,'test','https://id.example',
      'link','${external}','${hex()}','${request}','staff','tester');
      SELECT finish_identity_organization_binding(${other.org},'${request}','applied','${external}','Test')`;
  };
  const linkOrg = () => sql(linkSql('org'));
  const unlinkOrg = () => sql(`DELETE FROM identity_organization_links WHERE organization=${other.org}`);
  const old = hex(), fresh = hex();
  // The original invitation outlives its lease. A retry resolves the same invitee.
  const original = hex(), retry = hex();
  const begin = (request: string) => `SET cloud.candidate_id='${fixtureId()}'; SELECT status FROM operator_begin_customer_invitation(
    '${testKey}','Test','cleanup-test','owner@lease.example','Lease','Ag','test','https://id.example',
    '${request}','staff','tester')`;
  const finish = (request: string) => `SELECT operator_finish_customer_invitation(
    '${testKey}','org','owner','${request}','staff','tester',NULL)`;
  assert.equal(sql(`${begin(original)};
    UPDATE customer_invitations SET inviting_since=now()-interval '3 minutes' ${target};
    ${begin(retry)}; ${finish(retry)}`), 'pending\npending\ninvited');
  // A reused subject leaves only the conflicting organization ID for cleanup.
  const duplicate = hex();
  assert.equal(beginRace(duplicate, 'duplicate-owner', 'https://id.example'), 'pending');
  assert.equal(sql(finishRace(duplicate, 'other-org', 'owner')), 'conflict');
  const duplicateId = idOf(duplicate);
  for (const state of ['revoked', 'expired']) {
    const close = state === 'revoked'
      ? `SELECT status FROM operator_revoke_customer_invitation(${duplicateId},'${hex()}','staff','tester',
        'fixture-identity','https://id.example',false)`
      : `UPDATE customer_invitations SET expires_at=now() WHERE id=${duplicateId};
        SELECT expire_customer_invitations('${hex()}',${duplicateId})`;
    assert.equal(sql(`BEGIN; ${close};
      SELECT state,provider_cleanup,external_id,conflict_external_id FROM customer_invitations WHERE id=${duplicateId};
      ${linkSql('other-org')};
      DELETE FROM identity_organization_links WHERE organization=${other.org};
      UPDATE customer_invitations SET provider_cleanup=false,next_cleanup_at=NULL,provider_removed_at=now() WHERE id=${duplicateId};
      ${linkSql('other-org')}; ROLLBACK`),
    `${state === 'revoked' ? 'revoked' : '1'}\n${state}|t||other-org\npending\nconflict\npending\nconflict`);
  }
  assert.equal(linkOrg(), 'pending\napplied');
  const mixedKey = hex();
  assert.equal(beginRace(mixedKey, 'mixed-link', 'https://id.example'), 'pending');
  assert.equal(sql(`BEGIN; ${finishRace(mixedKey, 'org', mixedKey)};
    SELECT blocker FROM operator_revoke_customer_invitation(${idOf(mixedKey)},'${hex()}','staff','tester',
      'fixture-identity','https://id.example',true);
    SELECT count(*) FROM operator_claim_customer_cleanup(${idOf(mixedKey)},'${hex()}','fixture-identity',
      'https://id.example','staff','tester'); ROLLBACK`), 'conflict\nlinked_elsewhere\n0');
  assert.equal(sql(`SELECT issuer FROM identity_organization_links WHERE organization=${other.org}`), 'https://id.example');
  assert.equal(sql(`SELECT status FROM operator_revoke_customer_invitation(${idOf(testKey)},'${hex()}',
    'staff','tester','test','https://id.example',false)`), 'revoked');
  assert.equal(sql(lease(old)), '', 'committed link blocks claim');
  assert.equal(sql(`BEGIN; SELECT detach_identity_organization_binding(${other.org},2,'test','https://id.example',
    '${hex()}','staff','tester'); ROLLBACK`), 'detached');
  const bindingLock = holding(["SELECT lock_customer_organization('https://id.example','org')"], 2);
  await bindingLock.held;
  sql(`BEGIN; SET LOCAL lock_timeout='500ms'; UPDATE identity_organization_links
    SET external_name='Renamed' WHERE organization=${other.org}; COMMIT`);
  assert.equal(await bindingLock.exited, 0, 'metadata-only update skips the binding guard');
  unlinkOrg();
  const uncertain = hex();
  assert.equal(sql(lease(uncertain)), `${testKey}|f`);
  assert.equal(sql(`SELECT action,request_id,staff_subject FROM customer_invitation_events WHERE invitation=${idOf(testKey)}
    AND action='cleanup_requested'`),
    `cleanup_requested|${uncertain}|tester`);
  assert.equal(sql(resultSql(uncertain, 'provider_uncertain')), 't');
  assert.equal(linkOrg(), 'pending\nconflict', 'unknown outcome still fences links');
  unlinkOrg();
  assert.equal(sql(lease(old)), '');
  sql(expireLease);
  assert.equal(linkOrg(), 'pending\nconflict', 'uncertain cleanup still fences links after lease expiry');
  unlinkOrg();
  assert.equal(sql(resultSql(uncertain)), 't', 'expired result discarded');
  assert.equal(sql(lease(old)), `${testKey}|f`);
  assert.equal(sql(lease(fresh)), '');
  const contender = hex();
  assert.equal(sql(`SET cloud.candidate_id='${fixtureId()}'; SELECT status FROM operator_begin_customer_invitation('${contender}','Lease','lease-race',
    'owner@lease.example','Lease','Ag','test','https://id.example','${contender}','staff','tester');
    ${finishRace(contender, 'org', 'contender')};
    SELECT conflict_external_id FROM customer_invitations WHERE operation_key='${contender}'`), 'pending\nconflict\norg');
  assert.equal(linkOrg(), 'pending\nconflict', 'lease blocks link');
  unlinkOrg();
  sql(expireLease);
  assert.equal(sql(lease(fresh)), `${testKey}|f`);
  assert.equal(sql(`${resultSql(old)} SELECT removing_request,cleanup_recheck_at IS NULL
    FROM customer_invitations ${target}`), `t\n${fresh}|t`);
  assert.equal(sql(`SELECT request_id FROM customer_invitation_events WHERE invitation=${idOf(testKey)}
    AND action='cleanup_discarded' ORDER BY id`), `${uncertain}\n${old}`);
  assert.equal(sql(`UPDATE customer_invitations SET removing_since=clock_timestamp()-interval '30 seconds' ${target};
    CREATE TEMP TABLE first_lease AS SELECT removing_since FROM customer_invitations ${target};
    ${resultSql(fresh)} SELECT cleanup_recheck_at=first_lease.removing_since+interval '5 minutes'
    FROM customer_invitations CROSS JOIN first_lease ${target}`), 't\nt');

  // Record an early observation only after another session holds the row
  // across the shortened deadline. Only a new observation can close cleanup.
  const earlyToken = hex();
  sql(`UPDATE customer_invitations SET cleanup_recheck_at=clock_timestamp()+interval '2 seconds' ${target}`);
  assert.equal(sql(lease(earlyToken)), `${testKey}|f`);
  const blocked = holding([`SELECT id FROM customer_invitations ${target} FOR UPDATE`], 3);
  await blocked.held;
  assert.equal(sql(`SELECT clock_timestamp()<cleanup_recheck_at FROM customer_invitations ${target};
    ${resultSql(earlyToken)} SELECT clock_timestamp()>cleanup_recheck_at FROM customer_invitations ${target}`), 't\nt\nt');
  assert.equal(await blocked.exited, 0);
  // A lookup started before the final removal, but finishes after its lease was cleared.
  const delayed = hex();
  assert.equal(sql(`SELECT status FROM begin_identity_organization_binding(${other.org},0,'test','https://id.example',
    'link','org','${hex()}','${delayed}','staff','tester')`), 'pending');
  const last = hex();
  assert.equal(sql(lease(last)), `${testKey}|f`);
  assert.equal(sql(resultSql(last).replace("'org',false", "'org',true")), 'f');
  assert.equal(sql(`SELECT finish_identity_organization_binding(${other.org},'${delayed}','applied','org','Test');
    SELECT outcome FROM identity_organization_link_audit WHERE request_id='${delayed}'`), 'conflict\nrejected');
  unlinkOrg();

  // The original result arrives after confirmed removal. Only the audit may change.
  assert.equal(sql(`${finish(original)};
    SELECT provider_removed_at IS NOT NULL,provider_cleanup FROM customer_invitations ${target};
    SELECT action,detail FROM customer_invitation_events WHERE invitation=${idOf(testKey)}
      AND request_id='${original}' AND action='rejected'`), 'closed\nt|f\nrejected|provider_result_after_removal');
  assert.equal(sql(lease(hex())), '', 'late result does not reopen cleanup');
  assert.equal(linkOrg(), 'pending\nconflict', 'confirmed cleanup keeps the organization ID reserved');
  unlinkOrg();

  // The list pages through all invitations, newest first.
  sql(`INSERT INTO customer_invitations(id,operation_key,name,slug,provider_instance,issuer,state,staff_issuer,staff_subject,request_id)
    SELECT ${fixtureId()} + g,md5('bulk'||g),'Bulk '||g,'bulk-'||g,'fixture-identity','${issuer.origin}','revoked','${issuer.origin}',
      '${staffSubject}',md5('request'||g) FROM generate_series(1,55) g`);
  const total = Number(sql('SELECT count(*) FROM customer_invitations'));
  const seen: string[] = [];
  let next = '';
  do {
    const listed = await list(next);
    seen.push(...(listed.items as Record<string, unknown>[]).map(item => String(item.id)));
    next = typeof listed.next === 'string' ? listed.next : '';
  } while (next);
  assert.equal(seen.length, total);
  assert.equal(new Set(seen).size, total);
  assert.deepEqual(seen, sql('SELECT id FROM customer_invitations ORDER BY created_at DESC,id DESC').split('\n'));
}
