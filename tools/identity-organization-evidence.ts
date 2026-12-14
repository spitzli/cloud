import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { asRecord } from '../tests/client';

type Fixture = {
  dir: string;
  server: string;
  database: string;
  operatorIdentity: { subjects: string[] };
  staff: string;
  otherStaff: string;
  customer: string;
  storageHosts: string;
  sql(this: void, statement: string): string;
  launch(this: void, command: string[], settings: Record<string, string>): Promise<unknown>;
  port(this: void): Promise<number>;
  until(this: void, label: string, predicate: () => boolean | Promise<boolean>): Promise<void>;
};

function mockDirectory(token: string) {
  const active = 'ORGANIZATION_STATE_ACTIVE';
  const organizations = new Map([
    ['external-a', { id: 'external-a', name: 'External A', state: active }],
    ['external-b', { id: 'external-b', name: 'External B', state: active }],
  ]);
  let hidden = 0;
  let creates = 0;
  let unscopedLists = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.headers.get('authorization') !== `Bearer ${token}`) return new Response(null, { status: 401 });
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const path = new URL(request.url).pathname;
      const body = asRecord(await request.json());
      if (path === '/v2/organizations') {
        const { organizationId, name } = body;
        assert(typeof organizationId === 'string' && typeof name === 'string');
        creates++;
        organizations.set(organizationId, { id: organizationId, name, state: active });
        hidden = 3;
        return new Response(null, { status: 503 });
      }
      const query = asRecord(body.query);
      const filter: unknown = Array.isArray(body.queries) && body.queries.at(0);
      if (path === '/v2/organizations/_search') {
        if (filter) {
          const id = asRecord(asRecord(filter).idQuery).id;
          assert(typeof id === 'string');
          const organization = organizations.get(id);
          if (hidden && id !== 'external-a' && id !== 'external-b') {
            hidden--;
            return Response.json({ result: [] });
          }
          return Response.json({ result: organization ? [organization] : [] });
        }
        unscopedLists++;
        const offset = Number(query.offset);
        return Response.json({ result: [...organizations.values()].slice(offset, offset + Number(query.limit)) });
      }
      if (path === '/v2/users') {
        const organization = asRecord(asRecord(filter).organizationIdQuery).organizationId;
        assert(organization === 'external-a' || organization === 'external-b');
        if (query.offset === '1') return Response.json({ result: [] });
        return Response.json({ result: [{
          userId: 'external-subject',
          details: { resourceOwner: query.offset === '2' ? 'wrong-directory' : organization },
          state: 'USER_STATE_ACTIVE',
          human: { profile: { displayName: 'External User' }, email: { email: 'directory@example.test', isVerified: true } },
        }] });
      }
      return new Response(null, { status: 404 });
    },
  });
  return { server, creates: () => creates, unscopedLists: () => unscopedLists };
}

export async function testIdentityOrganizations(fixture: Fixture) {
  const { dir, server, database, operatorIdentity, staff, otherStaff, customer, storageHosts,
    sql, launch, port, until } = fixture;
  const [subject] = operatorIdentity.subjects;
  assert(subject);
  const [grpcPort, operatorPort, scopedPort, disabledPort, readOnlyPort] = await Promise.all([port(), port(), port(), port(), port()]);
  const directoryToken = randomBytes(32).toString('hex');
  const grpcToken = resolve(dir, 'identity-organization-grpc.token');
  const upstreamToken = resolve(dir, 'identity-organization-upstream.token');
  writeFileSync(grpcToken, randomBytes(32).toString('hex'), { mode: 0o600 });
  writeFileSync(upstreamToken, directoryToken, { mode: 0o600 });
  const directory = mockDirectory(directoryToken);
  try {
    const issuer = directory.server.url.origin;
    const providerConfig = resolve(dir, 'identity-organization-provider.yml');
    writeFileSync(providerConfig, JSON.stringify({
      listen: `127.0.0.1:${grpcPort}`, issuer, token_file: grpcToken, authentication: false,
      directory: { token_file: upstreamToken, allow_provisioning: true },
    }), { mode: 0o600 });
    await launch([resolve('target/debug/zitadel-identity-provider'), '--config', providerConfig], {});
    await until('identity organization gRPC listener', async () => {
      const connection = await Bun.connect({
        hostname: '127.0.0.1', port: grpcPort, socket: { data() {} },
      }).catch(() => undefined);
      connection?.end();
      return connection !== undefined;
    });
    const mainBinding = { plugin: 'fixture-directory', subjects: [subject] };
    const startOperator = async (operator: number, organizations?: object) => {
      const file = resolve(dir, `identity-organization-core-${operator}.yml`);
      writeFileSync(file, JSON.stringify({
        operator_identity: operatorIdentity,
        identity_plugins: {
          'fixture-directory': {
            manifest: resolve('.plugin-sources/zitadel/plugin.yml'),
            endpoint: `http://127.0.0.1:${grpcPort}`, issuer, token_file: grpcToken,
          },
        },
        identity_provider: { organizations },
      }), { mode: 0o600 });
      await launch([server, '--config', file, 'config-serve'], {
        CLOUD_CONFIG_DSN: database, CLOUD_CONFIG_LISTEN: `127.0.0.1:${operator}`,
        CLOUD_CONFIG_STORAGE_HOSTS: storageHosts,
      });
    };
    await startOperator(operatorPort, { ...mainBinding, allow_provisioning: true });
    await startOperator(scopedPort, { ...mainBinding, organization_ids: ['external-a'] });
    await startOperator(disabledPort);
    await startOperator(readOnlyPort, mainBinding);
    const origin = `http://127.0.0.1:${operatorPort}`;
    const endpoint = '/v1/operator/identity-organizations';
    const call = (path: string, method = 'GET', revision?: string, value?: object, token = staff) =>
      fetch(origin + endpoint + path, { method, headers: {
        authorization: `Bearer ${token}`,
        ...(revision ? { 'if-match': revision } : {}),
        ...(value ? { 'content-type': 'application/json' } : {}),
      }, body: value && JSON.stringify(value) });
    await until('identity organization Core operator endpoint', async () => (await call('')).ok);
    assert.equal((await call('', 'GET', undefined, undefined, customer)).status, 401);
    assert.equal((await call('', 'GET', undefined, undefined, otherStaff)).status, 403);
    const invite = {
      provisioningKey: randomBytes(16).toString('hex'), organizationName: 'Invited Company',
      email: 'tenant@example.test', givenName: 'Lea', familyName: 'Test', sendInvitation: false,
    };
    assert.equal((await call('/invitations', 'POST', undefined, invite)).status, 404);
    assert.equal((await call('/invitations', 'POST', undefined, invite, customer)).status, 401);
    assert.equal((await call(`/invitations/${invite.provisioningKey}`, 'DELETE')).status, 404);
    assert.equal((await call(`/invitations/${invite.provisioningKey}`, 'DELETE', undefined, undefined, customer)).status, 401);
    const archive = (token: string) => fetch(`${origin}/v1/operator/onboarded-organizations/1`,
      { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
    assert.equal((await archive(staff)).status, 404);
    assert.equal((await archive(customer)).status, 401);
    assert.equal((await archive(otherStaff)).status, 403);

    const listed = asRecord(await (await call('?limit=1')).json());
    assert(Array.isArray(listed.organizations) && listed.organizations.length === 1);
    assert.equal(asRecord(listed.organizations[0]).external_id, 'external-a');
    assert.equal(listed.next_cursor, '1');
    const otherProfile = (port: number, path: string, method = 'GET', body?: object, revision?: string) =>
      fetch(`http://127.0.0.1:${port}` + endpoint + path, { method, headers: {
        authorization: `Bearer ${staff}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(revision || body ? { 'if-match': revision ?? '"0"' } : {}),
      }, body: body && JSON.stringify(body) });
    await until('read-only organization endpoint', async () => (await otherProfile(readOnlyPort, '')).ok);
    const unscopedLists = directory.unscopedLists();
    await until('scoped organization endpoint', async () => (await otherProfile(scopedPort, '')).ok);
    await until('disabled organization endpoint', async () => (await otherProfile(disabledPort, '')).status === 404);
    const scoped = asRecord(await (await otherProfile(scopedPort, '')).json());
    assert(Array.isArray(scoped.organizations));
    assert.deepEqual(scoped.organizations.map(value => asRecord(value).external_id), ['external-a']);
    assert.equal((await otherProfile(scopedPort, '?cursor=invalid')).status, 400);
    assert.equal((await otherProfile(scopedPort, '/98210', 'PUT', { mode: 'link', external_id: 'external-b' })).status, 404);
    assert.equal((await otherProfile(scopedPort, '/98210', 'PUT', { mode: 'provision' })).status, 404);
    assert.equal(directory.creates(), 0);
    assert.equal(directory.unscopedLists(), unscopedLists);
    assert.equal((await call('?limit=101')).status, 400);

    const provisionedName = '🌸'.repeat(100);
    sql(`INSERT INTO cloud_organizations(id,slug,name)
      VALUES (98210,'fixture-directory-a','Fixture Directory A'), (98211,'fixture-directory-b','${provisionedName}')`);
    const org = '/98210';
    const other = '/98211';
    const detached = await call(org);
    assert.equal(detached.headers.get('etag'), '"0"');
    assert.deepEqual(await detached.json(), { state: 'detached' });
    assert.equal((await call(org + '/members')).status, 404);
    assert.equal((await call(org, 'PUT', undefined, { mode: 'link', external_id: 'external-a' })).status, 428);
    const race = await Promise.all(['external-a', 'external-b'].map(external_id =>
      call(org, 'PUT', '"0"', { mode: 'link', external_id })));
    assert.deepEqual(race.map(response => response.status).sort(), [200, 412]);
    const winner = asRecord(await race.find(response => response.ok)?.json());
    assert(typeof winner.external_id === 'string');
    assert.equal((await call(other, 'PUT', '"0"', { mode: 'link', external_id: winner.external_id })).status, 409);
    assert.equal((await call(org + '/groups')).status, 404);
    const members = asRecord(await (await call(org + '/members?limit=1')).json());
    assert(Array.isArray(members.members));
    assert.deepEqual(members.members, [{
      subject: 'external-subject', display_name: 'External User', email: 'directory@example.test',
      email_verified: true, active: true,
    }]);
    assert.equal(members.next_cursor, '1');
    assert.deepEqual(asRecord(await (await call(org + '/members?limit=1&cursor=1')).json()).members, []);
    assert.equal((await call(org + '/members?limit=1&cursor=2')).status, 502);
    assert.equal((await call(org, 'DELETE', '"1"')).status, 412);
    const removal = await call(org, 'DELETE', '"2"');
    assert.equal(removal.status, 204);
    assert.equal((await call(org + '/members')).status, 404);

    const uncertain = await call(other, 'PUT', '"2"', { mode: 'provision' });
    assert.equal(uncertain.status, 502);
    const uncertainId = uncertain.headers.get('x-request-id');
    assert(uncertainId && /^[a-f0-9]{32}$/.test(uncertainId));
    const pending = await call(other);
    assert.equal(pending.headers.get('etag'), '"4"');
    assert.equal(asRecord(await pending.json()).state, 'unknown');
    assert.equal((await call(other, 'DELETE', '"4"')).status, 409);
    assert.equal((await otherProfile(scopedPort, other + '/reconcile', 'POST', undefined, '"4"')).status, 404);
    assert.equal((await otherProfile(readOnlyPort, other + '/reconcile', 'POST', undefined, '"4"')).status, 404);
    assert.equal((await call(other)).headers.get('etag'), '"4"');
    const reconciled = await call(other + '/reconcile', 'POST', '"4"');
    assert.equal(reconciled.status, 200);
    const confirmed = asRecord(await reconciled.json());
    assert.equal(confirmed.state, 'linked');
    assert.equal(confirmed.external_name, provisionedName);
    assert.equal((await otherProfile(scopedPort, other)).status, 404);
    assert.equal((await otherProfile(scopedPort, other + '/members')).status, 404);
    assert.equal((await otherProfile(scopedPort, other, 'DELETE', undefined, reconciled.headers.get('etag') ?? undefined)).status, 404);
    sql(`INSERT INTO cloud_organizations(id,slug,name)
      VALUES (98212,'fixture-recovery-a','Fixture Recovery A'),(98213,'fixture-recovery-b','Fixture Recovery B')`);
    for (const [org, target] of [[98212, 'external-a'], [98213, 'external-b']] as const) {
      const key = randomBytes(16).toString('hex');
      sql(`SELECT status FROM begin_identity_organization_binding(
        ${org},0,'fixture-directory','${new URL(issuer).href}','link','${target}','${key}','${key}','${issuer}','${subject}')`);
      sql(`UPDATE identity_organization_links SET started_at = clock_timestamp() - interval '3 minutes' WHERE organization = ${org}`);
    }
    const allowed = await otherProfile(scopedPort, '/98212/reconcile', 'POST', undefined, '"1"');
    assert.equal(allowed.status, 200);
    assert.equal(asRecord(await allowed.json()).external_id, 'external-a');
    assert.equal((await otherProfile(scopedPort, '/98213/reconcile', 'POST', undefined, '"1"')).status, 404);
    assert.equal(sql('SELECT revision FROM identity_organization_links WHERE organization=98213'), '1');
    assert.equal(sql('SELECT target_id FROM identity_organization_links WHERE organization=98213'), 'external-b');
    assert.equal(directory.creates(), 1);
    assert.equal(sql(`SELECT outcome FROM identity_organization_link_audit WHERE request_id='${uncertainId}'`), 'unknown');
    assert.equal(sql('SELECT count(*) FROM organization_memberships WHERE organization IN (98210,98211)'), '0');
  } finally {
    await directory.server.stop(true);
  }
}
