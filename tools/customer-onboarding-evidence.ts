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
  /** Settings of the running operator config-serve (SaaS, accounts, operator identity). */
  operatorSettings: Record<string, unknown>;
  operatorEnv: Record<string, string>;
  /** An owner of another, already onboarded organization. */
  other: { org: string; token: string };
  sql(this: void, statement: string): string;
  launch(this: void, command: string[], settings: Record<string, string>): Promise<unknown>;
  port(this: void): Promise<number>;
  until(this: void, label: string, predicate: () => boolean | Promise<boolean>): Promise<void>;
};

// Operator invitation of a customer company (target note rule 9): invite → first
// sign-in makes the account owner of a bound organization → "Einrichtung starten"
// orders the one SaaS instance. Invitations are selected by verified token claims only.
export async function testCustomerOnboarding(ctx: Context) {
  const { dir, server, issuer, publicOrigin, ca, staff, staffSubject, other, sql, launch, port, until } = ctx;
  sql(`GRANT EXECUTE ON FUNCTION operator_begin_customer_invitation(text,text,text,text,text,text,text,text,text,text,text),
    operator_finish_customer_invitation(text,text,text,text,text,text), operator_list_customer_invitations()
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
  await launch([server, '--config', config, 'config-serve'], { ...ctx.operatorEnv, CLOUD_CONFIG_LISTEN: operatorAddress });
  const invite = (body: object, token = staff) => fetch(`http://${operatorAddress}/v1/operator/customer-invitations`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  await until('customer invitation operator API', async () => (await fetch(`http://${operatorAddress}/v1/operator/customer-invitations`,
    { headers: { authorization: `Bearer ${staff}` } })).ok);

  // Operator: staff only, reserved and taken slugs refused, provider failure retried with the same key.
  const key = randomBytes(16).toString('hex');
  const company = { operationKey: key, name: 'Kappa GmbH', slug: 'kappa', email: 'flaky-owner@kappa.example',
    givenName: 'Kim', familyName: 'Kappa' };
  assert.equal((await invite(company, other.token)).status, 401, 'customer token');
  for (const slug of ['admin', 'acme', 'i42', 'Kappa', 'kappa-']) {
    assert.equal((await invite({ ...company, operationKey: randomBytes(16).toString('hex'), slug })).status, 409, slug);
  }
  assert.equal((await invite({ ...company, operationKey: 'not-a-key' })).status, 400);
  const invitation = () => sql(`SELECT state||':'||coalesce(external_id,'-')||':'||coalesce(subject,'-') FROM customer_invitations WHERE operation_key='${key}'`);
  assert.equal((await invite(company)).status, 502, 'provider outcome unknown');
  assert.equal(invitation(), 'pending:-:-');
  const invited = await invite(company);
  assert.equal(invited.status, 200);
  const receipt = asRecord(await invited.json());
  assert.equal(receipt.state, 'invited');
  assert.equal(receipt.organizationId, `org-${key}`);
  assert.match(invited.headers.get('x-request-id') ?? '', /^[0-9a-f]{32}$/);
  assert.equal(invitation(), `invited:org-${key}:invited-${key}`);
  const replay = asRecord(await (await invite(company)).json());
  assert.equal(replay.id, receipt.id, 'retries return the same invitation');
  assert.equal((await invite({ ...company, name: 'Other' })).status, 409, 'same key, other inputs');
  assert.equal((await invite({ ...company, operationKey: randomBytes(16).toString('hex') })).status, 409, 'slug taken by an invitation');
  // A second invitation whose provider outcome stays unknown cannot be joined.
  const pendingKey = randomBytes(16).toString('hex');
  assert.equal((await invite({ ...company, operationKey: pendingKey, slug: 'lambda', email: 'flaky-l@lambda.example' })).status, 502);
  const listed = asRecord(await (await fetch(`http://${operatorAddress}/v1/operator/customer-invitations`,
    { headers: { authorization: `Bearer ${staff}` } })).json()).items as Record<string, unknown>[];
  assert.deepEqual(listed.map(item => [item.slug, item.state]), [['lambda', 'pending'], ['kappa', 'invited']]);

  // Core API as the invited account, the uninvited account and the owner of another organization.
  const email = company.email;
  const customer = issuer.accountToken(`invited-${key}`, true, {}, email);
  const pendingCustomer = issuer.accountToken(`invited-${pendingKey}`, true, {}, 'flaky-l@lambda.example');
  const stranger = issuer.accountToken('uninvited-directory-user', true, {}, 'stranger@kappa.example');
  const api = (path: string, token: string, method = 'GET', body?: object) => fetch(`${publicOrigin}${path}`, {
    method, tls: { ca }, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
  });
  assert.deepEqual(asRecord(await (await api('/v1/account/customer-setup', customer)).json()),
    { name: 'Kappa GmbH', slug: 'kappa', state: 'invited' });
  for (const token of [stranger, pendingCustomer, other.token]) {
    assert.equal((await api('/v1/account/customer-setup', token)).status, 404);
    assert.equal((await api('/v1/account/customer-setup/join', token, 'POST')).status, 404);
    assert.equal((await api('/v1/account/customer-setup/start', token, 'POST')).status, 404);
  }
  assert.equal(sql(`SELECT count(*) FROM identities WHERE subject IN ('uninvited-directory-user','invited-${pendingKey}')`), '0',
    'no principal, no organization for accounts without a confirmed invitation');
  assert.equal((await api('/v1/account/customer-setup/start', customer, 'POST')).status, 404, 'start before joining');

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
  assert.equal(sql(`SELECT state||':'||external_id||':'||provider_instance FROM identity_organization_links WHERE organization=${org}`),
    `linked:org-${key}:fixture-identity`);
  assert.equal(sql(`SELECT count(*) FROM instances WHERE organization=${org}`), '0', 'no instance before the start');
  assert.equal(sql(`SELECT count(*) FROM saas_installations WHERE organization=${org}`), '0');
  assert.equal(asRecord(await (await api('/v1/account/customer-setup/join', customer, 'POST')).json()).organization, org, 'join replays');
  await signIn(customer);
  assert.equal(sql(`SELECT count(*) FROM cloud_organizations WHERE slug='kappa'`), '1', 'a repeated sign-in creates nothing');
  assert.match(await (await page('/account')).text(), /Einrichtung starten/);

  // Tenant isolation: the new owner reaches only its own organization.
  assert.equal((await api(`/v1/account/organizations/${other.org}`, customer)).status, 404);
  assert.equal((await api(`/v1/account/organizations/${other.org}/instances`, customer)).status, 404);
  assert.equal((await api(`/v1/account/organizations/${org}/instances`, other.token)).status, 404);
  assert.equal((await api(`/v1/account/organizations/${org}`, stranger)).status, 403, 'unknown accounts hold no principal');
  assert.equal((await api('/v1/account/customer-setup/start', other.token, 'POST', { organization: org })).status, 404,
    'a body naming the organization selects nothing');

  // "Einrichtung starten" orders exactly one instance of the SaaS offering.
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

  // Audit: staff invitation, provider confirmation, join and start with request IDs.
  assert.equal(sql(`SELECT string_agg(e.action||':'||coalesce(e.staff_subject,'account'),',' ORDER BY e.id)
    FROM customer_invitation_events e JOIN customer_invitations c ON c.id=e.invitation WHERE c.operation_key='${key}'`),
  `invite:${staffSubject},invited:${staffSubject},joined:account,started:account`);
  assert.equal(sql(`SELECT count(*) FROM organization_audit WHERE organization=${org} AND action='organization.created'`), '1');
  assert.equal(sql(`SELECT operation||':'||outcome||':'||staff_subject FROM identity_organization_link_audit WHERE organization=${org}`),
    `link:applied:${staffSubject}`);
  assert.equal(sql(`SELECT state FROM customer_invitations WHERE operation_key='${pendingKey}'`), 'pending');
}
