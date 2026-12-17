import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { challenge, type ConsoleConfig, type Fetch } from '../apps/console/auth';
import { createConsole } from '../apps/console/server';
import { asRecord } from '../tests/client';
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
  holding(this: void, statements: string[], seconds?: number): { held: Promise<void>; exited: Promise<number> };
  waitingOnLock(this: void, role: string, label: string): Promise<void>;
};

const hex = () => randomBytes(16).toString('hex');

// Operator invitation of a customer company (target note rule 9): invite → first
// sign-in makes the account owner of a bound organization → "Einrichtung starten"
// orders the one SaaS instance. Invitations are selected by verified token claims only.
export async function testCustomerOnboarding(ctx: Context) {
  const { dir, server, issuer, publicOrigin, ca, staff, staffSubject, homeClaim, other, sql, launch, port, until, holding,
    waitingOnLock } = ctx;
  sql(`GRANT EXECUTE ON FUNCTION operator_begin_customer_invitation(text,text,text,text,text,text,text,text,text,text,text),
    operator_finish_customer_invitation(text,text,text,text,text,text,text), operator_list_customer_invitations(bigint,text),
    operator_read_customer_invitation(bigint), operator_revoke_customer_invitation(bigint,text,text,text,text,text,boolean),
    operator_customer_invitation_removed(bigint,text,boolean,text,text,text,text,text,text),
    operator_customer_invitation_verified(bigint,text,text,text), operator_customer_invitation_cleanups(text,text),
    operator_audit_identity_account(text,text,text,text,text,text,text,text,text), expire_customer_invitations(text),
    read_identity_organization_binding(bigint), finish_identity_organization_binding(bigint,text,text,text,text),
    begin_scoped_identity_organization_binding(bigint,bigint,text,text,text,text,text,text,text,text,text[],boolean),
    detach_identity_organization_binding(bigint,bigint,text,text,text,text,text)
    TO sandbox_instances_config`);

  // Identity plugin with organization account invitations.
  const grpc = `127.0.0.1:${await port()}`;
  const pluginToken = randomBytes(32).toString('hex');
  writeFileSync(resolve(dir, 'identity-fixture.token'), pluginToken, { mode: 0o600 });
  writeFileSync(resolve(dir, 'identity-fixture.yml'), 'name: fixture-identity\nkind: identity\nversion: 0.1.0\nsaas: true\n');
  await launch([resolve('target/debug/identity-fixture')], {
    PROVIDER_LISTEN: grpc, PROVIDER_ISSUER: issuer.origin, PROVIDER_TOKEN: pluginToken,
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
    ELSE e.actor END||coalesce(':'||e.detail,''),',' ORDER BY e.id) FROM customer_invitation_events e WHERE ${where}`);
  const events = (key: string) => eventsOf(`e.invitation=(SELECT id FROM customer_invitations WHERE operation_key='${key}')`);
  const keyEvents = (key: string) => eventsOf(`e.invitation IS NULL AND e.operation_key='${key}'`);
  const cleanup = (key: string) => sql(`SELECT state||':'||provider_cleanup||':'||cleanup_hold FROM customer_invitations
    WHERE operation_key='${key}'`);
  await until('customer invitation operator API', async () => (await operator('/customer-invitations')).ok);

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
  // The plugin contract: ASCII email of at most 200 bytes with a local part of at most 64, names of at most 100 bytes.
  for (const email of ['no-at-sign', 'a@b', 'x y@kappa.example', 'a@@kappa.example', `${'a'.repeat(190)}@k.example`,
    'jörg@kappa.example', `${'a'.repeat(65)}@kappa.example`]) {
    assert.equal((await invite({ ...company, operationKey: hex(), email })).status, 400, email);
  }
  for (const long of [{ name: 'ä'.repeat(51) }, { givenName: 'x'.repeat(101) }, { familyName: 'x'.repeat(101) }]) {
    assert.equal((await invite({ ...company, operationKey: hex(), ...long })).status, 400, JSON.stringify(long).slice(0, 20));
  }
  // The table enforces the same rules (normalized lower-case email).
  for (const email of ['Owner@kappa.example', `${'a'.repeat(65)}@kappa.example`, 'jörg@kappa.example']) {
    assert.throws(() => sql(`INSERT INTO customer_invitations(id,operation_key,name,slug,email,given_name,family_name,
      provider_instance,issuer,state,staff_issuer,staff_subject,request_id) VALUES (next_cloud_id(),'${hex()}','Check AG',
      'check-ag','${email}','C','Ag','fixture-identity','${issuer.origin}/','pending','${issuer.origin}','${staffSubject}','${hex()}')`), email);
  }
  assert.equal((await invite({ ...company, operationKey: 'not-a-key' })).status, 400);
  const invitation = () => sql(`SELECT state||':'||coalesce(external_id,'-')||':'||coalesce(subject,'-') FROM customer_invitations WHERE operation_key='${key}'`);
  assert.equal((await invite(company)).status, 502, 'provider refused');
  assert.equal(invitation(), 'pending:-:-');
  assert.equal(sql(`SELECT (inviting_since IS NULL)||':'||invite_ambiguous FROM customer_invitations WHERE operation_key='${key}'`),
    'true:false', 'a definite refusal ends the provider call');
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

  // Raw account routes use another key space and are audited in the database.
  const raw = hex();
  assert.equal((await operator('/identity-organizations/invitations', 'POST', { provisioningKey: raw, organizationName: 'Raw',
    email: 'raw@raw.example', givenName: 'R', familyName: 'Aw', sendInvitation: false })).status, 400, 'fixture accepts customer keys only');
  assert.equal((await operator(`/identity-organizations/invitations/${raw}`, 'DELETE')).status, 400);
  // The plugin refuses organization names and emails over 200 characters; Core refuses them first.
  for (const long of [{ organizationName: 'x'.repeat(201) }, { email: `${'a'.repeat(191)}@r.example` }, { givenName: 'x'.repeat(101) },
    { email: `${'a'.repeat(65)}@r.example` }]) {
    assert.equal((await operator('/identity-organizations/invitations', 'POST', { provisioningKey: hex(), organizationName: 'Raw',
      email: 'raw@raw.example', givenName: 'R', familyName: 'Aw', sendInvitation: false, ...long })).status, 400);
  }
  assert.equal(sql(`SELECT string_agg(operation||':'||outcome||':'||provisioning_key||':'||staff_subject,',' ORDER BY started_at)
    FROM identity_account_audit WHERE provisioning_key='organization-invite-${raw}'`),
  `invite:failed:organization-invite-${raw}:${staffSubject},remove:failed:organization-invite-${raw}:${staffSubject}`);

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
    family_name,provider_instance,issuer,state,staff_issuer,staff_subject,request_id) VALUES (next_cloud_id(),'${rhoKey}','Rho AG',
    'rho-ag','owner@rho.example','Rho','Ag','fixture-identity','${issuer.origin}/','pending','${issuer.origin}','${staffSubject}','${hex()}')`]);
  await rho.held;
  const creates = Promise.all([api('/v1/account/organizations', other.token, 'POST', { name: 'Rho', slug: 'rho-ag' }),
    ctx.createInstance(other.org, other.token, otherProject, 'rho-ag')]);
  await until('both creates wait on the slug lock', () =>
    sql(`SELECT count(*) FROM pg_stat_activity WHERE usename='sandbox_api' AND wait_event_type='Lock'`) === '2');
  assert.deepEqual((await creates).map(response => response.status), [409, 409], 'creates after the invitation');
  assert.equal(await rho.exited, 0);
  assert.equal(sql(`SELECT count(*) FROM instances WHERE slug='rho-ag'`), '0');
  assert.equal(sql(`SELECT count(*) FROM cloud_organizations WHERE slug='rho-ag'`), '0');
  sql(`UPDATE customer_invitations SET state='revoked',email=NULL,given_name=NULL,family_name=NULL WHERE operation_key='${rhoKey}'`);
  // ... and an organization slug committed while an invitation waits wins too.
  const otherSlug = sql(`SELECT slug FROM cloud_organizations WHERE id=${other.org}`);
  const tau = holding([`SELECT lock_slug('tau-ag')`, `UPDATE cloud_organizations SET slug='tau-ag' WHERE id=${other.org}`]);
  await tau.held;
  const tauKey = hex();
  const inviting = invite({ ...company, operationKey: tauKey, name: 'Tau AG', slug: 'tau-ag', email: 'owner@tau.example' });
  await waitingOnLock('sandbox_instances_config', 'the invitation waits on the slug lock');
  assert.equal((await inviting).status, 409, 'invitation after the organization');
  assert.equal(await tau.exited, 0);
  assert.equal(idOf(tauKey), '');
  sql(`UPDATE cloud_organizations SET slug='${otherSlug}' WHERE id=${other.org}`);

  // A token of another provider organization, or with another email, never joins the invitation.
  const foreign = issuer.accountToken(`invited-${key}`, true, {}, email, claim('home'));
  const renamed = issuer.accountToken(`invited-${key}`, true, {}, 'someone-else@kappa.example', claim(`org-${key}`));
  for (const token of [foreign, renamed]) {
    const refused = await api('/v1/account/customer-setup/join', token, 'POST');
    assert.equal(refused.status, 409);
    assert.equal(asRecord(asRecord(await refused.json()).failure).field, 'invitation');
  }
  assert.equal(sql(`SELECT count(*) FROM cloud_organizations WHERE slug='kappa'`), '0');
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
  const org = String(joined.organization);
  assert.equal(sql(`SELECT m.role FROM organization_memberships m JOIN identities i ON i.principal=m.principal
    WHERE i.subject='invited-${key}' AND m.organization=${org}`), 'owner');
  assert.equal(sql(`SELECT slug||':'||name FROM cloud_organizations WHERE id=${org}`), 'kappa:Kappa GmbH');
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
  assert.equal(sql(`SELECT count(*) FROM cloud_organizations WHERE slug='kappa'`), '1', 'a repeated sign-in creates nothing');
  assert.match(await (await page('/account')).text(), /Einrichtung starten/);
  assert.equal((await operator(`/customer-invitations/${idOf(key)}`, 'DELETE')).status, 409, 'no revoke after the join');

  // Joined: the instance slug stays reserved and the organization keeps its slug until the start.
  assert.equal((await ctx.createInstance(other.org, other.token, otherProject, 'kappa')).status, 409);
  assert.equal((await api(`/v1/account/organizations/${org}`, customer, 'PATCH', { slug: 'kappa-renamed' })).status, 409);
  assert.equal((await api(`/v1/account/organizations/${org}`, customer, 'PATCH', { name: 'Kappa Holding' })).status, 200);
  sql(`UPDATE cloud_organizations SET name='Kappa GmbH' WHERE id=${org}`);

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
  sql(`UPDATE cloud_organizations SET slug='kappa-org' WHERE id=${org}`);
  const started = await page('/account/customer-setup/start', 'POST');
  assert.equal(started.status, 303);
  assert.equal(started.headers.get('location'), `/account/organizations/${org}/instances`);
  const replayed = await api('/v1/account/customer-setup/start', customer, 'POST');
  assert.equal(replayed.status, 200);
  assert.deepEqual(asRecord(await replayed.json()), { name: 'Kappa GmbH', slug: 'kappa', state: 'started',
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

  // Concurrent joins and starts: one organization, link, instance, job and event each.
  const piKey = hex();
  assert.equal((await invite({ operationKey: piKey, name: 'Pi AG', slug: 'pi-ag', email: 'owner@pi.example',
    givenName: 'Pia', familyName: 'Pi' })).status, 200);
  const pi = issuer.accountToken(`invited-${piKey}`, true, {}, 'owner@pi.example', claim(`org-${piKey}`));
  const joins = await Promise.all(Array.from({ length: 6 }, () => api('/v1/account/customer-setup/join', pi, 'POST')));
  assert.deepEqual(joins.map(response => response.status), Array(6).fill(200));
  const piOrg = sql(`SELECT organization FROM customer_invitations WHERE operation_key='${piKey}'`);
  assert.equal(sql(`SELECT count(*) FROM cloud_organizations WHERE slug='pi-ag'`), '1');
  assert.equal(sql(`SELECT count(*) FROM identity_organization_links WHERE external_id='org-${piKey}'`), '1');
  assert.equal(sql(`SELECT count(*) FROM organization_memberships WHERE organization=${piOrg}`), '1');
  const starts = await Promise.all(Array.from({ length: 6 }, () => api('/v1/account/customer-setup/start', pi, 'POST')));
  assert.deepEqual(starts.map(response => response.status), Array(6).fill(200));
  assert.equal(sql(`SELECT string_agg(slug,',') FROM instances WHERE organization=${piOrg}`), 'pi-ag');
  assert.equal(sql(`SELECT count(*) FROM instance_jobs j JOIN instances i ON i.id=j.instance WHERE i.organization=${piOrg}`), '1');
  assert.equal(events(piKey), `invite:${staffSubject},invited:${staffSubject},joined:account,started:account`);
  // An owner demoted while the start waits on the organization lock: the start sees the new role and is
  // refused; the join only reports the state; the sign-in works.
  const demotion = holding([`SELECT 1 FROM cloud_organizations WHERE id=${piOrg} FOR UPDATE`,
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
  sql(`UPDATE cloud_organizations SET archived_at=clock_timestamp() WHERE id=${piOrg}`);
  // After the join only the link admits the account, so the archive ends its admission.
  assert.equal((await api('/v1/account/customer-setup', pi)).status, 403);
  assert.equal((await api('/v1/account/customer-setup/join', pi, 'POST')).status, 403);
  assert.equal((await callback(pi)).status, 403, 'no sign-in lockout, no admission');
  assert.equal(sql(`SELECT (email IS NULL)::text FROM customer_invitations WHERE operation_key='${piKey}'`), 'true',
    'the archive erases the contact email');
  // The archived organization's provider side is removed on request, never automatically.
  assert.equal(cleanup(piKey), 'started:false:false');
  const archivedRemoval = await operator(`/customer-invitations/${idOf(piKey)}`, 'DELETE');
  assert.equal(archivedRemoval.status, 200);
  assert.deepEqual({ ...asRecord(await archivedRemoval.json()), removed: undefined }, { id: idOf(piKey), state: 'started',
    organizationId: `org-${piKey}`, removed: undefined, cleanupPending: false, failure: null });
  assert.equal(cleanup(piKey), 'started:false:false');
  assert.match(events(piKey), new RegExp(`,cleanup:${staffSubject}:organization_archived,(removed:[^,]+:org-${piKey}(,|$))+`));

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
  assert.equal((await api('/v1/account/customer-setup/start', phi, 'POST')).status, 200);
  assert.equal(sql(`SELECT string_agg(slug,',') FROM instances WHERE organization=${phiOrg}`), 'phi-ag');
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
  assert.equal(sql(`SELECT count(*) FROM cloud_organizations WHERE slug='mu-kg'`), '0');

  // A provider organization linked elsewhere is never joined (409 and an event, not a 500).
  const xiKey = hex();
  assert.equal((await invite({ operationKey: xiKey, name: 'Xi SE', slug: 'xi-se', email: 'owner@xi.example',
    givenName: 'Xi', familyName: 'Se' })).status, 200);
  sql(`INSERT INTO identity_organization_links(organization,provider_instance,issuer,revision,provisioning_key,provisioning_name,
    external_id,external_name,state,request_id) SELECT ${other.org},provider_instance,issuer,1,'${hex()}','Xi',external_id,'Xi','linked','${hex()}'
    FROM customer_invitations WHERE operation_key='${xiKey}'`);
  const xi = issuer.accountToken(`invited-${xiKey}`, true, {}, 'owner@xi.example', claim(`org-${xiKey}`));
  assert.equal((await api('/v1/account/customer-setup/join', xi, 'POST')).status, 409);
  assert.equal(sql(`SELECT count(*) FROM identities WHERE subject='invited-${xiKey}'`), '0', 'the refused join rolled back');
  // Without any organization the account gets the regular "not yet released" page, never a 409.
  const unreleased = await callback(xi);
  assert.equal(unreleased.status, 403);
  assert.match(await unreleased.text(), /Konto noch nicht freigegeben/);
  sql(`DELETE FROM identity_organization_links WHERE organization=${other.org}`);
  assert.match(events(xiKey), /rejected:account:provider_organization_linked_elsewhere/);

  // Revoke: before the join only; the slug is free, the contact data erased, the provider
  // organization removed through the plugin, the account no longer admitted.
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
  const replayedRevoke = await operator(`/customer-invitations/${idOf(omicronKey)}`, 'DELETE');
  assert.equal(replayedRevoke.status, 200, 'revoke replays; a confirmed removal stays confirmed');
  assert.equal(asRecord(await replayedRevoke.json()).removed, false);
  assert.equal((await api('/v1/account/customer-setup', omicron)).status, 403);
  assert.equal(sql(`SELECT state||':'||(email IS NULL AND given_name IS NULL AND family_name IS NULL) FROM customer_invitations
    WHERE operation_key='${omicronKey}'`), 'revoked:true');
  assert.match(events(omicronKey), new RegExp(`^invite:${staffSubject},invited:${staffSubject},revoked:${staffSubject},`
    + `(removed:[^,]+:(absent:)?org-${omicronKey},)*removed:${staffSubject}:absent:org-${omicronKey}$`));
  assert.match(events(omicronKey), new RegExp(`removed:[^,]+:org-${omicronKey}`));
  assert.equal((await invite({ operationKey: omicronKey, name: 'Omikron GmbH', slug: 'omikron', email: 'owner@omikron.example',
    givenName: 'Oma', familyName: 'Mikron' })).status, 409, 'a revoked key stays closed');
  assert.match(events(omicronKey), /,rejected:[^,]+:operation_key_closed$/);
  assert.equal((await invite({ operationKey: hex(), name: 'Omikron GmbH', slug: 'omikron', email: 'new@omikron.example',
    givenName: 'Oma', familyName: 'Mikron' })).status, 200, 'the slug is free again');
  assert.equal((await operator(`/customer-invitations/${idOf(pendingKey)}`, 'DELETE')).status, 200, 'pending invitations are revoked too');
  assert.equal(sql(`SELECT state FROM customer_invitations WHERE operation_key='${pendingKey}'`), 'revoked');

  // Revoke while the provider call runs: the late provider result is removed again, and the
  // cleanup stays pending (shown in the list) until no invitation call can create it anew.
  const upsilonKey = hex();
  const upsilonInvite = invite({ operationKey: upsilonKey, name: 'Ypsilon AG', slug: 'ypsilon', email: 'slow-owner@ypsilon.example',
    givenName: 'Yps', familyName: 'Ilon' });
  await until('slow invitation pending', () => idOf(upsilonKey) !== '');
  // Attempts are serialized: a retry while the call runs starts no second provider call.
  assert.equal((await invite({ operationKey: upsilonKey, name: 'Ypsilon AG', slug: 'ypsilon', email: 'slow-owner@ypsilon.example',
    givenName: 'Yps', familyName: 'Ilon' })).status, 409, 'busy');
  const early = await operator(`/customer-invitations/${idOf(upsilonKey)}`, 'DELETE');
  assert.equal(early.status, 202);
  assert.deepEqual(asRecord(await early.json()), { id: idOf(upsilonKey), state: 'revoked', organizationId: `org-${upsilonKey}`,
    removed: false, cleanupPending: true, failure: null });
  const pendingRow = ((await list()).items as Record<string, unknown>[]).find(item => item.id === idOf(upsilonKey));
  assert.equal(pendingRow?.providerCleanup, true);
  assert.equal((await upsilonInvite).status, 409, 'the late provider result is refused');
  assert.equal(sql(`SELECT state||':'||provider_cleanup||':'||(inviting_since IS NULL) FROM customer_invitations
    WHERE operation_key='${upsilonKey}'`), 'revoked:false:true');
  assert.match(events(upsilonKey), new RegExp(`^invite:${staffSubject},rejected:${staffSubject}:provider_call_running,`
    + `revoked:${staffSubject},removed:${staffSubject}:absent:org-${upsilonKey},rejected:${staffSubject}:provider_result_after_close,`
    + `.*removed:[^,]+:org-${upsilonKey}`));
  // A repeated revoke finds nothing left to remove.
  assert.deepEqual(asRecord(await (await operator(`/customer-invitations/${idOf(upsilonKey)}`, 'DELETE')).json()),
    { id: idOf(upsilonKey), state: 'revoked', organizationId: `org-${upsilonKey}`, removed: false, cleanupPending: false, failure: null });

  // An unknown invitation outcome keeps the call claimed (retries are busy), and a removal that sees
  // nothing is only a snapshot: the sweep confirms it once the claim lapsed and again at the recheck.
  const chiKey = hex();
  const chi = { operationKey: chiKey, name: 'Chi AG', slug: 'chi-ag', email: 'uncertain-owner@chi.example', givenName: 'Chi', familyName: 'Ag' };
  assert.equal((await invite(chi)).status, 502, 'outcome unknown');
  assert.equal(sql(`SELECT (inviting_since IS NOT NULL)||':'||invite_ambiguous FROM customer_invitations
    WHERE operation_key='${chiKey}'`), 'true:true');
  assert.equal((await invite(chi)).status, 409, 'busy while the call may still run');
  const chiRevoked = await operator(`/customer-invitations/${idOf(chiKey)}`, 'DELETE');
  assert.equal(chiRevoked.status, 202, 'no removal is final while the call may still create the organization');
  assert.equal(cleanup(chiKey), 'revoked:true:false');
  sql(`UPDATE customer_invitations SET inviting_since=clock_timestamp()-interval '3 minutes' WHERE operation_key='${chiKey}'`);
  await until('ambiguous removal awaits its recheck', () =>
    sql(`SELECT (cleanup_recheck_at IS NOT NULL)::text FROM customer_invitations WHERE operation_key='${chiKey}'`) === 'true');
  assert.equal(cleanup(chiKey), 'revoked:true:false');
  sql(`UPDATE customer_invitations SET cleanup_recheck_at=clock_timestamp() WHERE operation_key='${chiKey}'`);
  await until('recheck confirms the removal', () => cleanup(chiKey) === 'revoked:false:false');
  assert.match(events(chiKey), new RegExp(`^invite:${staffSubject},rejected:${staffSubject}:provider_uncertain,`
    + `rejected:${staffSubject}:provider_call_running,revoked:${staffSubject},removed:${staffSubject}:org-${chiKey},`
    + `removed:system:absent:org-${chiKey},removed:system:absent:org-${chiKey}$`));

  // A provider that does not see the organization yet: the recheck finds and removes it.
  const lagKey = hex();
  assert.equal((await invite({ operationKey: lagKey, name: 'Lag AG', slug: 'lag-ag', email: 'lagging-owner@lag.example',
    givenName: 'La', familyName: 'Ag' })).status, 200);
  // (The sweep runs every second here and may take a removal attempt before the staff call.)
  assert.equal((await operator(`/customer-invitations/${idOf(lagKey)}`, 'DELETE')).status, 202);
  sql(`UPDATE customer_invitations SET cleanup_recheck_at=clock_timestamp() WHERE operation_key='${lagKey}'`);
  await until('lagging removal confirmed', () => cleanup(lagKey) === 'revoked:false:false');
  assert.match(events(lagKey), new RegExp(`removed:[^,]+:absent:org-${lagKey},removed:system:org-${lagKey}$`));

  // Uncertain and refused removals stay pending and are retried by the sweep.
  const stuckKey = hex();
  assert.equal((await invite({ operationKey: stuckKey, name: 'Stuck AG', slug: 'stuck-ag', email: 'stuck-owner@stuck.example',
    givenName: 'St', familyName: 'Uck' })).status, 200);
  const stuck = await operator(`/customer-invitations/${idOf(stuckKey)}`, 'DELETE');
  assert.equal(stuck.status, 202);
  assert.match(String(asRecord(await stuck.json()).failure), /^(uncertain|conflict)$/);
  await until('sweep finishes the removal', () => cleanup(stuckKey) === 'revoked:false:false');
  assert.match(events(stuckKey), new RegExp(`revoked:${staffSubject},remove_failed:[^,]+:provider_uncertain,`
    + `remove_failed:[^,]+:provider_conflict,removed:system:org-${stuckKey}$`));

  // A verified account is never removed automatically: the revoke is refused with a code, the expiry
  // sweep holds the cleanup, and only a deliberate removal ends it.
  const verifiedKey = hex();
  assert.equal((await invite({ operationKey: verifiedKey, name: 'Vau AG', slug: 'vau-ag', email: 'verified-owner@vau.example',
    givenName: 'Va', familyName: 'U' })).status, 200);
  const refusedRevoke = await operator(`/customer-invitations/${idOf(verifiedKey)}`, 'DELETE');
  assert.equal(refusedRevoke.status, 409);
  assert.equal(asRecord(await refusedRevoke.json()).code, 'accountVerified');
  assert.equal(cleanup(verifiedKey), 'invited:false:false');
  sql(`UPDATE customer_invitations SET expires_at=clock_timestamp()-interval '1 second' WHERE operation_key='${verifiedKey}'`);
  await until('expiry sweep holds the verified account', () => cleanup(verifiedKey) === 'expired:true:true');
  const held = ((await list()).items as Record<string, unknown>[]).find(item => item.id === idOf(verifiedKey));
  assert.equal(held?.cleanupHold, true);
  assert.equal((await operator(`/customer-invitations/${idOf(verifiedKey)}`, 'DELETE')).status, 409, 'still verified');
  assert.equal((await operator(`/customer-invitations/${idOf(verifiedKey)}?confirm=other`, 'DELETE')).status, 400);
  const deliberate = await operator(`/customer-invitations/${idOf(verifiedKey)}?confirm=verified-account`, 'DELETE');
  assert.equal(deliberate.status, 200);
  assert.equal(asRecord(await deliberate.json()).cleanupPending, false);
  assert.equal(cleanup(verifiedKey), 'expired:false:false');
  assert.match(events(verifiedKey), new RegExp(`^invite:${staffSubject},invited:${staffSubject},`
    + `rejected:${staffSubject}:account_verified,expired:system,remove_failed:system:account_verified,`
    + `remove_failed:${staffSubject}:account_verified,cleanup:${staffSubject}:verified_account_confirmed,`
    + `(removed:[^,]+:absent:org-${verifiedKey},)?removed:[^,]+:org-${verifiedKey}(,removed:[^,]+:absent:org-${verifiedKey})?$`));

  // Removal is bound to the inviting provider: under another one the cleanup stays pending.
  const psiKey = hex();
  assert.equal((await invite({ operationKey: psiKey, name: 'Psi AG', slug: 'psi-ag', email: 'owner@psi.example',
    givenName: 'Psi', familyName: 'Ag' })).status, 200);
  sql(`UPDATE customer_invitations SET provider_instance='previous-identity' WHERE operation_key='${psiKey}'`);
  const moved = await operator(`/customer-invitations/${idOf(psiKey)}`, 'DELETE');
  assert.equal(moved.status, 202);
  assert.equal(asRecord(await moved.json()).failure, 'provider_changed');
  assert.equal(cleanup(psiKey), 'revoked:true:false');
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
  // the provider organization.
  await until('expiry sweep', () => cleanup(sigmaKey) === 'expired:false:false');
  assert.equal(sql(`SELECT (email IS NULL AND given_name IS NULL AND family_name IS NULL)::text FROM customer_invitations
    WHERE operation_key='${sigmaKey}'`), 'true');
  assert.match(events(sigmaKey), new RegExp(`,expired:system,removed:system:org-${sigmaKey}$`));
  assert.match(sql(`SELECT e.request_id FROM customer_invitation_events e JOIN customer_invitations c ON c.id=e.invitation
    WHERE c.operation_key='${sigmaKey}' AND e.action='expired'`), /^[0-9a-f]{32}$/, 'sweep request ID');

  // The list pages through all invitations, newest first.
  sql(`INSERT INTO customer_invitations(id,operation_key,name,slug,provider_instance,issuer,state,staff_issuer,staff_subject,request_id)
    SELECT next_cloud_id(),md5('bulk'||g),'Bulk '||g,'bulk-'||g,'fixture-identity','${issuer.origin}/','revoked','${issuer.origin}',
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
  assert.deepEqual(seen, [...seen].sort((x, y) => (BigInt(y) > BigInt(x) ? 1 : -1)));
}
