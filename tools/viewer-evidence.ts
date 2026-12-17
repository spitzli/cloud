import assert from 'node:assert/strict';
import { asRecord } from '../tests/client';

type Member = { org: string; project: string; principal: string; token: string };
export type ViewerContext = {
  publicOrigin: string;
  ca: string;
  operatorOrigin: string;
  staff: string;
  staffSubject: string;
  issuerOrigin: string;
  viewerToken: string;
  viewsDomain: string;
  serviceToken: string;
  /** Operator API that accepts the shared service token. */
  serviceOrigin: string;
  saasOffering: string;
  spec: Record<string, unknown>;
  values: Record<string, unknown>;
  owner: Member;
  other: Member;
  /** Organization members of `owner.org` with project.admin, project.deployer and project.reader. */
  members: { admin: string; deployer: string; reader: string; adminPrincipal: string };
  stepUp: () => string;
  sql: (statement: string) => string;
  sqlError: (statement: string) => string;
};

// Database viewer (ADR 0010): SaaS ban in validation, SQL and at runtime; per-user grants with IAM,
// customer approval and reasons; 60-second single-use tickets bound to the view origin; sessions
// re-admitted against Core so revocation, withdrawal, IAM and state changes apply at once.
export async function viewerEvidence(ctx: ViewerContext) {
  const { publicOrigin, ca, operatorOrigin, staff, staffSubject, viewerToken, viewsDomain, sql, sqlError, owner, other } = ctx;
  const operator = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}, token = staff) =>
    fetch(`${operatorOrigin}/v1/operator${path}`, { method, headers: { authorization: `Bearer ${token}`,
      'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const account = (org: string, token: string, path: string, method = 'GET', body?: unknown) =>
    fetch(`${publicOrigin}/v1/account/organizations/${org}/instances${path}`, { method, tls: { ca },
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
  const internal = (path: string, body: unknown, token = viewerToken) => fetch(`${publicOrigin}/internal/v1/viewer/${path}`, {
    method: 'POST', tls: { ca }, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body) });

  // SaaS ban: the operator API, the SQL function, the table trigger and a mode switch all refuse it.
  const viewerSpec = { ...ctx.spec, tools: [{ id: 'database-viewer', theme: 'default' }] };
  const plan = String(asRecord(ctx.spec.deploy).plan);
  const saasRevision = await operator(`/offerings/${ctx.saasOffering}/revisions`, 'POST', { spec: viewerSpec });
  assert.equal(saasRevision.status, 400);
  assert.match(String(asRecord(await saasRevision.json()).detail), /SaaS-mode offerings cannot include the database-viewer/);
  const staffSql = `SELECT set_config('cloud.config_staff_issuer','${ctx.issuerOrigin}',false),
    set_config('cloud.config_staff_subject','${staffSubject}',false)`;
  assert.equal(ctx.sql(`WITH staff AS MATERIALIZED (${staffSql})
    SELECT operator_add_offering_revision(${ctx.saasOffering},'${JSON.stringify(viewerSpec)}'::jsonb,'${'0'.repeat(31)}a') FROM staff`), '-3');
  assert.match(sqlError(`INSERT INTO offering_revisions(offering,revision,schema_version,spec,plan,request_id)
    VALUES (${ctx.saasOffering},99,1,'${JSON.stringify(viewerSpec)}'::jsonb,'${plan}','${'0'.repeat(31)}b')`),
  /SaaS-mode offerings cannot include the database viewer/);

  // A customer-run (non-SaaS) catalog offering with the viewer.
  const created = await operator('/offerings', 'POST', { slug: 'selfhosted', name: 'Self-hosted', visibility: 'catalog' });
  assert.equal(created.status, 201);
  const selfhosted = String(asRecord(await created.json()).id);
  assert.equal((await operator(`/offerings/${selfhosted}/revisions`, 'POST', { spec: viewerSpec })).status, 201);
  assert.equal((await operator(`/offerings/${selfhosted}/revisions/1/activate`, 'POST', {})).status, 200);
  assert.match(sqlError(`UPDATE offerings SET saas_mode=true WHERE id=${selfhosted}`), /cannot include the database viewer/);
  const made = await account(owner.org, owner.token, '', 'POST',
    { project: owner.project, offering: 'selfhosted', slug: 'acme-db', revision: 1, values: ctx.values });
  assert.equal(made.status, 201);
  const vid = String(asRecord(await made.json()).id);
  const origin = `https://${vid}.${viewsDomain}`;
  const viewer = async (token = owner.token) => asRecord(await (await account(owner.org, token, `/${vid}/viewer`)).json());
  assert.equal((await viewer()).enabled, false, 'not before the instance is ready');
  assert.equal((await account(owner.org, owner.token, `/${vid}/viewer/ticket`, 'POST', {})).status, 409);
  sql(`UPDATE instances SET state='ready',observed_generation=desired_generation WHERE id=${vid}`);
  assert.deepEqual(await viewer(), { enabled: true, operatorAccess: false, grants: [], events: [] });

  // Tickets: 60 seconds, single use, bound to the instance's view origin; only hashes are stored.
  const ticket = async (token = owner.token, org = owner.org) => {
    const response = await account(org, token, `/${vid}/viewer/ticket`, 'POST', {});
    if (!response.ok) return { status: response.status, ticket: '' };
    const body = asRecord(await response.json());
    assert.equal(body.expiresIn, 60);
    const url = new URL(String(body.url));
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, '/.spitzli/redeem');
    return { status: response.status, ticket: url.searchParams.get('ticket') ?? '' };
  };
  const first = await ticket();
  assert.match(first.ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(sql(`SELECT bool_and(expires_at<=now()+interval '60 seconds' AND consumed_at IS NULL) FROM instance_viewer_tickets`), 't');
  assert.equal(sql(`SELECT count(*) FROM instance_viewer_tickets WHERE token_hash=sha256(convert_to('${first.ticket}','UTF8'))`), '1');
  assert.equal((await internal('redeem', { ticket: first.ticket, origin }, 'wrong-token')).status, 401);
  assert.equal((await internal('redeem', { ticket: first.ticket, origin: `https://1.${viewsDomain}` })).status, 403, 'other origin');
  assert.equal((await internal('redeem', { ticket: first.ticket, origin })).status, 403, 'consumed by the failed attempt');
  const expired = await ticket();
  sql(`UPDATE instance_viewer_tickets SET expires_at=now()-interval '1 second' WHERE consumed_at IS NULL`);
  assert.equal((await internal('redeem', { ticket: expired.ticket, origin })).status, 403, 'expired');
  const redeem = async (value: string) => {
    const response = await internal('redeem', { ticket: value, origin });
    assert.equal(response.status, 200);
    return asRecord(await response.json());
  };
  const opened = await ticket();
  const session = await redeem(opened.ticket);
  assert.deepEqual({ ...session, session: undefined, expiresAt: undefined },
    { instance: vid, user: `principal:${owner.principal}`, operator: false, session: undefined, expiresAt: undefined });
  assert(Number(session.expiresAt) <= Date.now() / 1000 + 4 * 3600 + 5);
  assert.equal((await internal('redeem', { ticket: opened.ticket, origin })).status, 403, 'single use');
  const admit = (value: unknown, at = origin) => internal('admit', { session: value, origin: at });
  assert.equal((await admit(session.session)).status, 200);
  assert.equal((await admit(session.session, `https://1.${viewsDomain}`)).status, 403);
  assert.equal((await internal('admit', { session: session.session, origin }, 'wrong-token')).status, 401);

  // Organization and IAM: other organizations see nothing; reader and deployer lack instances.viewer.open.
  assert.equal((await ticket(other.token)).status, 404);
  assert.equal((await ticket(owner.token, other.org)).status, 404);
  assert.equal((await ticket(ctx.members.reader)).status, 403);
  assert.equal((await ticket(ctx.members.deployer)).status, 403);
  const memberSession = await redeem((await ticket(ctx.members.admin)).ticket);
  assert.equal(memberSession.user, `principal:${ctx.members.adminPrincipal}`);
  assert.equal((await admit(memberSession.session)).status, 200);
  const binding = sql(`SELECT scope||','||resource||','||effect||','||ordinal||','||role FROM iam_bindings
    WHERE principal=${ctx.members.adminPrincipal} AND resource=${owner.project}`).split(',');
  sql(`DELETE FROM iam_bindings WHERE principal=${ctx.members.adminPrincipal} AND resource=${owner.project}`);
  assert.equal((await admit(memberSession.session)).status, 403, 'IAM is re-evaluated on admission');
  sql(`INSERT INTO iam_bindings(scope,resource,effect,ordinal,principal,role) VALUES ('${binding[0]}',${binding[1]},
    '${binding[2]}',${binding[3]},${ctx.members.adminPrincipal},'${binding[4]}')`);
  assert.equal((await admit(memberSession.session)).status, 200);

  // Revocation in the database: members revoke only their own grant, owners any.
  const grants = (await viewer()).grants as Record<string, unknown>[];
  const grantOf = (principal: string) => String(grants.find(grant => grant.principal === principal)?.id);
  assert.equal((await account(owner.org, ctx.members.reader, `/${vid}/viewer/grants/${grantOf(owner.principal)}`, 'DELETE')).status, 403);
  assert.equal((await account(owner.org, owner.token, `/${vid}/viewer/grants/${grantOf(ctx.members.adminPrincipal)}`, 'DELETE')).status, 204);
  assert.equal((await admit(memberSession.session)).status, 403, 'revoked grant');
  assert.equal((await admit(session.session)).status, 200, 'other grants stay');
  const deleteGrant = await account(owner.org, owner.token, `/${vid}/viewer/grants/${grantOf(owner.principal)}`, 'DELETE');
  assert.equal(deleteGrant.status, 204);
  assert.equal((await admit(session.session)).status, 403);

  // Operators: customer approval first, then a reasoned grant with a fresh MFA login.
  const stepped = { 'x-spitzli-step-up': ctx.stepUp() };
  assert.equal(asRecord(await (await operator(`/instances/${vid}/viewer`)).json()).operatorAccess, false);
  assert.equal((await operator(`/instances/${vid}/viewer/ticket`, 'POST', {})).status, 403, 'no grant');
  assert.equal((await operator(`/instances/${vid}/viewer/grant`, 'POST', { reason: 'support 7' })).status, 403, 'no step-up');
  const viaService = await fetch(`${ctx.serviceOrigin}/v1/operator/instances/${vid}/viewer/grant`, { method: 'POST',
    headers: { authorization: `Bearer ${ctx.serviceToken}`, 'content-type': 'application/json', ...stepped },
    body: JSON.stringify({ reason: 'support 7' }) });
  assert.equal(viaService.status, 403, 'the shared service token never grants');
  assert.equal((await operator(`/instances/${vid}/viewer/grant`, 'POST', { reason: 'support 7' }, stepped)).status, 403, 'not approved');
  assert.equal((await account(owner.org, ctx.members.reader, `/${vid}/viewer/operator-access`, 'PUT', { allowed: true })).status, 403);
  assert.equal((await account(owner.org, ctx.members.admin, `/${vid}/viewer/operator-access`, 'PUT', { allowed: true })).status, 403,
    'organization owners and admins only');
  assert.equal((await account(owner.org, owner.token, `/${vid}/viewer/operator-access`, 'PUT', { allowed: true })).status, 200);
  assert.equal((await operator(`/instances/${vid}/viewer/grant`, 'POST', { reason: ' ' }, stepped)).status, 400);
  const granted = await operator(`/instances/${vid}/viewer/grant`, 'POST', { reason: 'support 7' }, stepped);
  assert.equal(granted.status, 200);
  const staffTicket = await operator(`/instances/${vid}/viewer/ticket`, 'POST', {});
  assert.equal(staffTicket.status, 200);
  const staffUrl = new URL(String(asRecord(await staffTicket.json()).url));
  assert.equal(staffUrl.origin, origin);
  const staffSession = await redeem(staffUrl.searchParams.get('ticket') ?? '');
  assert.equal(staffSession.user, `staff:${staffSubject}`);
  assert.equal(staffSession.operator, true);
  assert.equal((await admit(staffSession.session)).status, 200);
  const trail = (await viewer()).events as Record<string, unknown>[];
  const staffEvents = trail.filter(event => event.operator);
  assert.deepEqual(staffEvents.map(event => [event.action, event.staffSubject, event.reason]),
    [['grant', staffSubject, 'support 7'], ['open', staffSubject, null]]);
  assert(trail.some(event => event.action === 'approve' && event.actor === owner.principal));

  // Withdrawal revokes operator grants at once; the open session fails its next admission.
  assert.equal((await account(owner.org, owner.token, `/${vid}/viewer/operator-access`, 'PUT', { allowed: false })).status, 200);
  assert.equal((await admit(staffSession.session)).status, 403);
  assert.equal((await operator(`/instances/${vid}/viewer/ticket`, 'POST', {})).status, 403);
  assert.deepEqual(((await viewer()).grants as unknown[]).length, 0);
  assert.deepEqual(asRecord(await (await operator(`/instances/${vid}/viewer/grant`, 'DELETE')).json()), { revoked: false });

  // Instance state and ending: deleting stops admission; an ended session never comes back.
  const late = await redeem((await ticket()).ticket);
  sql(`UPDATE instances SET state='deleting' WHERE id=${vid}`);
  assert.equal((await admit(late.session)).status, 403);
  sql(`UPDATE instances SET state='ready' WHERE id=${vid}`);
  assert.equal((await admit(late.session)).status, 200);
  assert.equal((await internal('end', { session: late.session })).status, 204);
  assert.equal((await admit(late.session)).status, 403);

  // Defense in depth: a SaaS-mode revision forced past the trigger still opens nothing.
  sql(`SET session_replication_role=replica;
    INSERT INTO offering_revisions(offering,revision,schema_version,spec,plan,request_id,approved_at,approval_request_id,
      approved_by_issuer,approved_by_subject)
      VALUES (${ctx.saasOffering},98,1,'${JSON.stringify(viewerSpec)}'::jsonb,'${plan}',
        '${'0'.repeat(31)}c',now(),'${'0'.repeat(31)}c','https://staff.example.invalid','forced');
    INSERT INTO instances(id,organization,project,offering,revision,slug,state,address,viewer_operator_access)
      VALUES (9400000000000001,${owner.org},${owner.project},${ctx.saasOffering},98,'acme-saas-forced','ready',
        'acme-saas-forced.apps.example.invalid',true);`);
  assert.equal(sql('SELECT instance_viewer_enabled(9400000000000001)'), 'f');
  const forced = await account(owner.org, owner.token, '/9400000000000001/viewer/ticket', 'POST', {});
  assert.equal(forced.status, 409);
  assert.equal((await operator('/instances/9400000000000001/viewer/grant', 'POST', { reason: 'x' }, stepped)).status, 409);
  sql(`SET session_replication_role=replica; DELETE FROM instance_viewer_events WHERE instance=9400000000000001;
    DELETE FROM instance_viewer_grants WHERE instance=9400000000000001; DELETE FROM instances WHERE id=9400000000000001;
    DELETE FROM offering_revisions WHERE offering=${ctx.saasOffering} AND revision=98;`);
  sql(`UPDATE instances SET state='deleted' WHERE id=${vid}`);
}
