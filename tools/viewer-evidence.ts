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
  /** The API's separate loopback listener for /internal/v1/viewer/*. */
  viewerOrigin: string;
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
  /** Statements on one connection; prints each result. */
  sqlSteps: (statements: string[]) => string;
  sqlError: (statement: string) => string;
  holding: (statements: string[], seconds?: number) => { held: Promise<void>; exited: Promise<number> };
  waitingOnLock: (role: string, label: string) => Promise<void>;
};

// Database viewer (ADR 0010): SaaS ban in validation, SQL, activation, mode changes and at runtime;
// per-user grants with IAM, customer approval, blocks and reasons; 8-hour operator grants behind a
// fresh MFA login; 60-second single-use tickets bound to the view origin; 1-hour sessions re-admitted
// against Core so revocation, withdrawal, IAM and state changes apply at once; a complete, paged trail.
export async function viewerEvidence(ctx: ViewerContext) {
  const { publicOrigin, ca, operatorOrigin, staff, staffSubject, viewerToken, viewsDomain, sql, sqlError, owner, other } = ctx;
  const operator = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}, token = staff) =>
    fetch(`${operatorOrigin}/v1/operator${path}`, { method, headers: { authorization: `Bearer ${token}`,
      'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const account = (org: string, token: string, path: string, method = 'GET', body?: unknown) =>
    fetch(`${publicOrigin}/v1/account/organizations/${org}/instances${path}`, { method, tls: { ca },
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
  const internal = (path: string, body: unknown, token = viewerToken) => fetch(`${ctx.viewerOrigin}/internal/v1/viewer/${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body) });
  // The plugin endpoints are not on the public listener.
  const publicRedeem = await fetch(`${publicOrigin}/internal/v1/viewer/redeem`, { method: 'POST', tls: { ca },
    headers: { authorization: `Bearer ${viewerToken}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(publicRedeem.status, 404);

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
  const switchMode = await operator(`/offerings/${selfhosted}`, 'PATCH', { expectedVersion: 2, saasMode: true });
  assert.equal(switchMode.status, 409);
  assert.equal(asRecord(await switchMode.json()).code, 'saasViewer');
  // A SaaS-mode revision with the viewer from before the ban is never activated.
  sql(`SET session_replication_role=replica;
    INSERT INTO offering_revisions(offering,revision,schema_version,spec,plan,request_id)
      VALUES (${ctx.saasOffering},97,1,'${JSON.stringify(viewerSpec)}'::jsonb,'${plan}','${'0'.repeat(31)}d');`);
  const activated = await operator(`/offerings/${ctx.saasOffering}/revisions/97/activate`, 'POST', {});
  assert.equal(activated.status, 400);
  assert.match(String(asRecord(await activated.json()).error), /cannot include the database-viewer/);
  assert.equal(sql(`SELECT approved_at IS NULL FROM offering_revisions WHERE offering=${ctx.saasOffering} AND revision=97`), 't');
  sql(`SET session_replication_role=replica; DELETE FROM offering_revisions WHERE offering=${ctx.saasOffering} AND revision=97`);
  const made = await account(owner.org, owner.token, '', 'POST',
    { project: owner.project, offering: 'selfhosted', slug: 'acme-db', revision: 1, values: ctx.values });
  assert.equal(made.status, 201);
  const vid = String(asRecord(await made.json()).id);
  const origin = `https://${vid}.${viewsDomain}`;
  const viewer = async (token = owner.token) => asRecord(await (await account(owner.org, token, `/${vid}/viewer`)).json());
  assert.equal((await viewer()).enabled, false, 'not before the instance is ready');
  assert.equal((await account(owner.org, owner.token, `/${vid}/viewer/ticket`, 'POST', {})).status, 409);
  sql(`UPDATE instances SET state='ready',observed_generation=desired_generation WHERE id=${vid}`);
  assert.deepEqual(await viewer(), { enabled: true, operatorAccess: false, grants: [], blocks: [] });
  // A clean active revision cannot take viewer access from an older live pin.
  assert.equal((await operator(`/offerings/${selfhosted}/revisions`, 'POST', { spec: ctx.spec })).status, 201);
  assert.equal((await operator(`/offerings/${selfhosted}/revisions/2/activate`, 'POST', {})).status, 200);
  const pinnedViewer = await operator(`/offerings/${selfhosted}`, 'PATCH', { expectedVersion: 3, saasMode: true });
  assert.equal(pinnedViewer.status, 409);
  assert.equal(asRecord(await pinnedViewer.json()).code, 'saasViewer');
  assert.equal((await viewer()).enabled, true);
  assert.equal(sql('SELECT id FROM offerings WHERE saas_mode'), ctx.saasOffering);
  const trailPage = async (after?: string) => asRecord(await (await account(owner.org, owner.token,
    `/${vid}/viewer/events${after ? `?after=${after}` : ''}`)).json());
  const trail = async () => {
    const all: Record<string, unknown>[] = [];
    for (let page = await trailPage(); ; page = await trailPage(String(page.nextCursor))) {
      all.push(...page.items as Record<string, unknown>[]);
      if (!page.nextCursor) return all;
    }
  };
  assert.deepEqual(await trail(), []);

  // The runner learns from the apply job whether the offering may open viewer tunnels.
  const claimed = (instance: string) => ctx.sqlSteps(['BEGIN',
    `UPDATE instance_jobs SET due_at=now()+interval '1 day' WHERE outcome IS NULL AND instance<>${instance}`,
    `UPDATE instance_jobs SET due_at=now(),lease_until=NULL WHERE outcome IS NULL AND instance=${instance}`,
    `SELECT instance||':'||viewer FROM claim_instance_job(ARRAY['eu'])`, 'ROLLBACK']);
  assert.equal(claimed(vid), `${vid}:true`);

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
  assert(Number(session.expiresAt) <= Date.now() / 1000 + 3600 + 5, 'customer sessions last at most 1 hour');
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
  const pending = await ticket(ctx.members.admin);
  const opens = () => sql(`SELECT count(*) FROM instance_viewer_events WHERE instance=${vid} AND action='open'`);
  const opensBefore = opens();
  sql(`DELETE FROM iam_bindings WHERE principal=${ctx.members.adminPrincipal} AND resource=${owner.project}`);
  assert.equal((await admit(memberSession.session)).status, 403, 'IAM is re-evaluated on admission');
  assert.equal((await internal('redeem', { ticket: pending.ticket, origin })).status, 403, 'IAM refuses the redeem');
  assert.equal(opens(), opensBefore, 'no open event without admission');
  sql(`INSERT INTO iam_bindings(scope,resource,effect,ordinal,principal,role) VALUES ('${binding[0]}',${binding[1]},
    '${binding[2]}',${binding[3]},${ctx.members.adminPrincipal},'${binding[4]}')`);
  assert.equal((await admit(memberSession.session)).status, 200);

  // Revocation in the database: members revoke only their own grant, owners any.
  const grants = (await viewer()).grants as Record<string, unknown>[];
  const grantOf = (principal: string) => String(grants.find(grant => grant.principal === principal)?.id);
  assert.equal((await account(owner.org, ctx.members.reader, `/${vid}/viewer/grants/${grantOf(owner.principal)}`, 'DELETE')).status, 403);
  const adminGrant = grantOf(ctx.members.adminPrincipal);
  assert.equal((await account(owner.org, owner.token, `/${vid}/viewer/grants/${adminGrant}`, 'DELETE')).status, 204);
  assert.equal((await admit(memberSession.session)).status, 403, 'revoked grant');
  assert.equal((await admit(session.session)).status, 200, 'other grants stay');
  // A revocation by an owner blocks new grants until an owner or admin lifts it.
  assert.equal((await ticket(ctx.members.admin)).status, 403, 'blocked');
  const blocks = (await viewer()).blocks as Record<string, unknown>[];
  assert.deepEqual(blocks.map(block => [block.id, block.principal, block.revokedBy]), [[adminGrant, ctx.members.adminPrincipal, owner.principal]]);
  assert.equal((await account(owner.org, ctx.members.reader, `/${vid}/viewer/blocks/${adminGrant}`, 'DELETE')).status, 403);
  assert.equal((await account(owner.org, owner.token, `/${vid}/viewer/blocks/${adminGrant}`, 'DELETE')).status, 204);
  assert.deepEqual((await viewer()).blocks, []);
  const readmitted = await redeem((await ticket(ctx.members.admin)).ticket);
  // Revoking one's own grant leaves no block.
  const ownGrant = String(((await viewer()).grants as Record<string, unknown>[])
    .find(grant => grant.principal === ctx.members.adminPrincipal)?.id);
  assert.equal((await account(owner.org, ctx.members.admin, `/${vid}/viewer/grants/${ownGrant}`, 'DELETE')).status, 204);
  assert.equal((await admit(readmitted.session)).status, 403);
  assert.deepEqual((await viewer()).blocks, []);
  assert.equal((await ticket(ctx.members.admin)).status, 200, 'no block after a self-revocation');

  // Redeem locks the instance and the grant: a revocation committed while it waits refuses it.
  const lockedTicket = await ticket();
  const ownerGrant = grantOf(owner.principal);
  const hold = ctx.holding([`SELECT 1 FROM instances WHERE id=${vid} FOR UPDATE`,
    `UPDATE instance_viewer_grants SET revoked_at=now() WHERE id=${ownerGrant}`]);
  await hold.held;
  const racing = internal('redeem', { ticket: lockedTicket.ticket, origin });
  await ctx.waitingOnLock('sandbox_api', 'redeem waits for the instance lock');
  assert.equal(await hold.exited, 0);
  assert.equal((await racing).status, 403, 'redeem saw the revocation');
  assert.equal((await admit(session.session)).status, 403);
  sql(`UPDATE instance_viewer_grants SET revoked_at=NULL WHERE id=${ownerGrant}`);
  assert.equal((await admit(session.session)).status, 200);
  const deleteGrant = await account(owner.org, owner.token, `/${vid}/viewer/grants/${grantOf(owner.principal)}`, 'DELETE');
  assert.equal(deleteGrant.status, 204);
  assert.equal((await admit(session.session)).status, 403);

  // Operators: customer approval first, then a reasoned grant with a fresh MFA login.
  const stepped = { 'x-spitzli-step-up': ctx.stepUp() };
  assert.equal(asRecord(await (await operator(`/instances/${vid}/viewer`)).json()).operatorAccess, false);
  const noStepUp = await operator(`/instances/${vid}/viewer/ticket`, 'POST', {});
  assert.equal(noStepUp.status, 403, 'tickets need a fresh MFA login too');
  assert.equal(asRecord(await noStepUp.json()).code, 'reauthenticate');
  assert.equal((await operator(`/instances/${vid}/viewer/ticket`, 'POST', {}, stepped)).status, 403, 'no grant');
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
  const staffGrant = String(asRecord(await granted.json()).grant);
  // Every request is logged with its reason; the open grant keeps its 8-hour expiry.
  assert.equal((await operator(`/instances/${vid}/viewer/grant`, 'POST', { reason: 'support 7, again' }, stepped)).status, 200);
  assert.equal(sql(`SELECT expires_at>now()+interval '7 hours 59 minutes' AND expires_at<=created_at+interval '8 hours'
    FROM instance_viewer_grants WHERE id=${staffGrant}`), 't');
  const staffTicket = await operator(`/instances/${vid}/viewer/ticket`, 'POST', {}, stepped);
  assert.equal(staffTicket.status, 200);
  const staffUrl = new URL(String(asRecord(await staffTicket.json()).url));
  assert.equal(staffUrl.origin, origin);
  const staffSession = await redeem(staffUrl.searchParams.get('ticket') ?? '');
  const issuerDigest = sql(`SELECT left(encode(sha256(convert_to('${ctx.issuerOrigin}','UTF8')),'hex'),16)`);
  assert.equal(staffSession.user, `staff:${issuerDigest}:${staffSubject}`, 'the issuer is part of the user');
  assert.equal(staffSession.operator, true);
  assert(Number(staffSession.expiresAt) <= Date.now() / 1000 + 3600 + 5, 'operator sessions last at most 1 hour');
  assert.equal((await admit(staffSession.session)).status, 200);
  const staffEvents = (await trail()).filter(event => event.operator);
  assert.deepEqual(staffEvents.map(event => [event.action, event.staffSubject, event.reason]),
    [['grant_no_mfa', staffSubject, 'support 7'], ['grant_not_approved', staffSubject, 'support 7'],
      ['grant_invalid_reason', staffSubject, undefined], ['grant', staffSubject, 'support 7'], ['grant', staffSubject, 'support 7, again'], ['open', staffSubject, 'support 7']]);
  assert((await trail()).some(event => event.action === 'approve' && event.actor === owner.principal));
  // Expired operator grants admit nothing and issue no tickets.
  sql(`UPDATE instance_viewer_grants SET expires_at=now()-interval '1 second' WHERE id=${staffGrant}`);
  assert.equal((await admit(staffSession.session)).status, 403, 'expired grant');
  assert.equal((await operator(`/instances/${vid}/viewer/ticket`, 'POST', {}, stepped)).status, 403);
  const renewed = await operator(`/instances/${vid}/viewer/grant`, 'POST', { reason: 'support 8' }, stepped);
  assert.equal(renewed.status, 200);
  const renewedGrant = String(asRecord(await renewed.json()).grant);
  assert.notEqual(renewedGrant, staffGrant);
  // Offboarding: config-serve revokes grants of staff that left the allowlist (here called directly).
  const renewedSession = await redeem(new URL(String(asRecord(await (await operator(`/instances/${vid}/viewer/ticket`, 'POST', {}, stepped))
    .json()).url)).searchParams.get('ticket') ?? '');
  assert.equal(sql(`SELECT operator_revoke_unlisted_viewer_grants('${ctx.issuerOrigin}',ARRAY['${staffSubject}'],'${'0'.repeat(31)}e')`), '0');
  assert.equal(sql(`SELECT operator_revoke_unlisted_viewer_grants('${ctx.issuerOrigin}',ARRAY['someone-else'],'${'0'.repeat(31)}e')`), '1');
  assert.equal((await admit(renewedSession.session)).status, 403, 'offboarded staff');
  // A revocation by the customer blocks the staff member until the block is lifted.
  const again = await operator(`/instances/${vid}/viewer/grant`, 'POST', { reason: 'support 9' }, stepped);
  assert.equal(again.status, 200);
  const againGrant = String(asRecord(await again.json()).grant);
  assert.equal((await account(owner.org, owner.token, `/${vid}/viewer/grants/${againGrant}`, 'DELETE')).status, 204);
  const blockedGrant = await operator(`/instances/${vid}/viewer/grant`, 'POST', { reason: 'support 10' }, stepped);
  const denied = (await trail()).filter(event => ['grant_no_mfa', 'grant_not_approved', 'grant_blocked', 'ticket_expired'].includes(String(event.action)));
  assert.deepEqual(denied.map(event => event.action), ['grant_no_mfa', 'grant_not_approved', 'ticket_expired', 'grant_blocked']);
  assert.equal(new Set(denied.map(event => event.requestId)).size, 4);
  for (const event of denied) {
    assert.equal(event.staffSubject, staffSubject);
    assert.match(String(event.requestId), /^[a-f0-9]{32}$/);
  }
  assert.equal(blockedGrant.status, 403);
  assert.match(String(asRecord(await blockedGrant.json()).error), /revoked your viewer access/);
  assert.equal((await account(owner.org, owner.token, `/${vid}/viewer/blocks/${againGrant}`, 'DELETE')).status, 204);
  assert.equal((await operator(`/instances/${vid}/viewer/grant`, 'POST', { reason: 'support 11' }, stepped)).status, 200);

  // Withdrawal revokes operator grants at once; the open session fails its next admission.
  assert.equal((await account(owner.org, owner.token, `/${vid}/viewer/operator-access`, 'PUT', { allowed: false })).status, 200);
  assert.equal((await operator(`/instances/${vid}/viewer/ticket`, 'POST', {}, stepped)).status, 403);
  assert.deepEqual(((await viewer()).grants as Record<string, unknown>[]).filter(grant => grant.operator).length, 0);
  assert.deepEqual((await viewer()).blocks, [], 'a withdrawal leaves no block');
  assert.deepEqual(asRecord(await (await operator(`/instances/${vid}/viewer/grant`, 'DELETE')).json()), { revoked: false });

  // The trail stays complete however long it gets: pages of 50, oldest first.
  sql(`INSERT INTO instance_viewer_events(instance,action,actor,request_id)
    SELECT ${vid},'open',${owner.principal},'${'0'.repeat(31)}f' FROM generate_series(1,120)`);
  const total = Number(sql(`SELECT count(*) FROM instance_viewer_events WHERE instance=${vid}`));
  const firstPage = await trailPage();
  assert.equal((firstPage.items as unknown[]).length, 50);
  const everything = await trail();
  assert.equal(everything.length, total);
  assert.equal(new Set(everything.map(event => event.id)).size, total);
  assert.equal(everything[0]?.action, 'grant', 'oldest first');
  assert.equal((await account(other.org, other.token, `/${vid}/viewer/events`)).status, 404);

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
  assert.equal(ctx.sqlSteps(['BEGIN', `INSERT INTO instance_jobs(instance,kind,generation,request_id)
      VALUES (9400000000000001,'apply',1,'${'0'.repeat(31)}c')`,
    `UPDATE instance_jobs SET due_at=now()+interval '1 day' WHERE outcome IS NULL AND instance<>9400000000000001`,
    `SELECT instance||':'||viewer FROM claim_instance_job(ARRAY['eu'])`, 'ROLLBACK']), '9400000000000001:false');
  const forced = await account(owner.org, owner.token, '/9400000000000001/viewer/ticket', 'POST', {});
  assert.equal(forced.status, 409);
  assert.equal((await operator('/instances/9400000000000001/viewer/grant', 'POST', { reason: 'x' }, stepped)).status, 409);
  sql(`SET session_replication_role=replica; DELETE FROM instance_viewer_events WHERE instance=9400000000000001;
    DELETE FROM instance_viewer_grants WHERE instance=9400000000000001; DELETE FROM instances WHERE id=9400000000000001;
    DELETE FROM offering_revisions WHERE offering=${ctx.saasOffering} AND revision=98;`);
  sql(`UPDATE instances SET state='deleted' WHERE id=${vid}`);
}
