import { CloudError, FailureCode, operationId, projectId } from '@spitzli/cloud-client';
import { grpcTransport } from '@spitzli/cloud-client/node';
import { asRecord, image } from '../tests/client';
import { apiAudience, type startIssuer } from '../tests/issuer';

type Context = {
  issuer: ReturnType<typeof startIssuer>;
  firstOrigin: string;
  secondOrigin: string;
  secondGrpc: string;
  ownerAccount: string;
  memberAccount: string;
  ownerProduct: string;
  memberProduct: string;
  workspace: string;
  project: string;
  otherWorkspace: string;
  otherProject: string;
  sql: (query: string) => string;
  until: (label: string, check: () => boolean | Promise<boolean>) => Promise<void>;
};

function typedId(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value)) throw new Error('Invalid workspace evidence ID');
  return value;
}

export async function testWorkspaceInvitations(ctx: Context) {
  const memberEmail = 'workspace-second@example.invalid';
  const workspaces = '/v1/account/workspaces';
  const invitations = `${workspaces}/${ctx.workspace}/invitations`;
  const members = `${workspaces}/${ctx.workspace}/members`;
  const redeem = '/v1/account/workspace-invitations/accept';
  const apps = (project: string) => `/v1/projects/${project}/apps`;
  const http = (origin: string, path: string, token: string, method = 'GET', data?: unknown, key?: string) =>
    fetch(origin + path, {
      method, headers: { authorization: `Bearer ${token}`,
        ...(data !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(key ? { 'idempotency-key': key } : {}) },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    });
  const createInvite = async (role = 'viewer') => {
    const response = await http(ctx.firstOrigin, invitations, ctx.ownerAccount, 'POST', { email: memberEmail, role });
    const value = asRecord(await response.json());
    if (response.status !== 201 || response.headers.get('cache-control') !== 'no-store'
        || typeof value.token !== 'string' || !/^[a-f0-9]{64}$/.test(value.token)) {
      throw new Error(`Could not create workspace invitation (HTTP ${response.status})`);
    }
    return { token: value.token, id: typedId(value.id), requestId: response.headers.get('x-request-id') };
  };
  const accept = (origin: string, account: string, token: string) => http(origin, redeem, account, 'POST', { token });

  const invite = await createInvite();
  const expired = await createInvite();
  ctx.sql(`UPDATE workspace_invitations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${expired.id}`);
  const stranger = ctx.issuer.accountToken('workspace-invite-stranger', true, {}, 'stranger@example.invalid');
  const strangerWorkspace = await http(ctx.firstOrigin, '/v1/account/personal-workspace', stranger, 'POST');
  if (strangerWorkspace.status !== 200
      || (await accept(ctx.secondOrigin, stranger, invite.token)).status !== 404
      || (await accept(ctx.secondOrigin, ctx.memberAccount, expired.token)).status !== 404
      || (await accept(ctx.secondOrigin, ctx.memberProduct, invite.token)).status !== 401
      || (await accept(ctx.secondOrigin, ctx.issuer.accountToken('workspace-second', false, {}, memberEmail), invite.token)).status !== 403) {
    throw new Error('Workspace invitation accepted an expired, wrong-email or wrong-profile credential');
  }
  const crossed = await Promise.all([ctx.firstOrigin, ctx.secondOrigin].map(origin => accept(origin, ctx.memberAccount, invite.token)));
  if (crossed.map(reply => reply.status).sort().join(',') !== '200,404') {
    throw new Error('Concurrent invitation redemption across replicas did not produce one member');
  }
  const joined = crossed.find(response => response.status === 200);
  if (!joined) throw new Error('Missing accepted invitation');
  const joinedBody = asRecord(await joined.json());
  const principal = typedId(joinedBody.principal);
  const inviteAudit = ctx.sql(`SELECT request_id FROM workspace_membership_audit WHERE invitation=${invite.id} ORDER BY id`).split('\n');
  if (joinedBody.workspace !== ctx.workspace || joinedBody.role !== 'viewer'
      || inviteAudit[0] !== invite.requestId || inviteAudit[1] !== joined.headers.get('x-request-id') || inviteAudit.length !== 2) {
    throw new Error('Invitation audit and accepted membership did not match');
  }
  const visible = asRecord(await (await http(ctx.secondOrigin, workspaces, ctx.memberAccount)).json()).items;
  const roster = asRecord(await (await http(ctx.firstOrigin, members, ctx.ownerAccount)).json()).items;
  const membershipVisible = Array.isArray(visible) && visible.some(item => asRecord(item).id === ctx.workspace);
  const personalVisible = Array.isArray(visible) && visible.some(item => asRecord(item).id === ctx.otherWorkspace);
  const rosterMatches = Array.isArray(roster) && roster.length === 2 && roster.some(value => {
    const item = asRecord(value);
    return item.principal === principal && item.email === memberEmail && item.role === 'viewer';
  });
  const memberList = await http(ctx.secondOrigin, members, ctx.memberAccount);
  const memberInvite = await http(ctx.secondOrigin, invitations, ctx.memberAccount, 'POST', { email: memberEmail, role: 'viewer' });
  const appList = await http(ctx.secondOrigin, apps(ctx.project), ctx.memberProduct);
  const viewerCreate = await http(ctx.secondOrigin, apps(ctx.project), ctx.memberProduct, 'POST', { name: 'must-deny', image }, 'viewer-create');
  if (!membershipVisible || !personalVisible || !rosterMatches || memberList.status !== 404
      || memberInvite.status !== 404 || appList.status !== 200 || viewerCreate.status !== 403) {
    throw new Error(`Workspace access mismatch ${JSON.stringify({
      membershipVisible, personalVisible, rosterMatches,
      memberList: memberList.status, memberInvite: memberInvite.status, appList: appList.status, viewerCreate: viewerCreate.status,
    })}`);
  }

  const projectMembers = `/v1/account/projects/${ctx.project}/members`;
  const projectMember = `${projectMembers}/${principal}`;
  if ((await http(ctx.secondOrigin, projectMembers, ctx.memberAccount)).status !== 404
      || (await http(ctx.firstOrigin, projectMembers, ctx.ownerProduct)).status !== 401
      || (await http(ctx.firstOrigin, `/v1/account/projects/${ctx.otherProject}/members`, ctx.ownerAccount)).status !== 404) {
    throw new Error('Project IAM was visible outside its workspace or with a product token');
  }
  const projectGrant = await http(ctx.firstOrigin, projectMember, ctx.ownerAccount, 'PUT', { role: 'admin' });
  const scopedRoster = asRecord(await (await http(ctx.secondOrigin, projectMembers, ctx.memberAccount)).json());
  const scopedMembers = scopedRoster.items;
  if (projectGrant.status !== 204 || scopedRoster.workspace !== ctx.workspace || scopedRoster.canManageAdmins !== false
      || !Array.isArray(scopedMembers) || scopedMembers.length !== 1
      || asRecord(scopedMembers[0]).principal !== principal || asRecord(scopedMembers[0]).role !== 'admin'
      || (await http(ctx.secondOrigin, projectMember, ctx.memberAccount, 'DELETE')).status !== 404
      || ctx.sql(`SELECT request_id FROM project_iam_audit WHERE project=${ctx.project} AND target=${principal}`)
        !== projectGrant.headers.get('x-request-id')) {
    throw new Error('Project IAM role, delegated authority, or audit did not match across replicas');
  }

  const pendingInvite = await createInvite('deployer');
  const app = await http(ctx.firstOrigin, apps(ctx.project), ctx.ownerProduct, 'POST', { name: 'membership-watch', image }, 'membership-watch');
  const receipt = asRecord(await app.json());
  if (app.status !== 202) throw new Error(`Could not start a pending provisioning operation (HTTP ${app.status})`);
  const operation = typedId(asRecord(receipt.operation).value);
  const appId = typedId(asRecord(receipt.app).value);
  ctx.sql(`INSERT INTO project_roles (project,principal,role) VALUES (${ctx.project},${principal},'deployer');
           INSERT INTO workload_log_grants (project,app,principal) VALUES (${ctx.project},${appId},${principal})`);
  const watched = grpcTransport({ target: ctx.secondGrpc, insecureLoopback: true, accessToken: () => ctx.memberProduct });
  try {
    const cursors: number[] = [];
    const closed = watched.watch({ project: projectId(ctx.project), operation: operationId(operation) },
      event => { cursors.push(event.cursor); }, AbortSignal.timeout(8_000)).then(() => null, (error: unknown) => error);
    await ctx.until('initial workspace watch event on replica B', () => cursors.length === 1);
    const response = await http(ctx.firstOrigin, `${members}/${principal}`, ctx.ownerAccount, 'DELETE');
    if (response.status !== 204) throw new Error(`Workspace revocation failed with HTTP ${response.status}`);
    ctx.sql(`UPDATE operations SET state=2,attempts=1 WHERE id=${operation};
      INSERT INTO outbox (project,operation,cursor,event_id,state,attempts) VALUES (${ctx.project},${operation},2,901,2,1)`);
    const outcome = await closed;
    if (!(outcome instanceof CloudError) || outcome.failure.code !== FailureCode.FORBIDDEN || cursors.join(',') !== '1') {
      throw new Error('An operation watch on replica B survived revocation on replica A or emitted the later event');
    }
    if ((await http(ctx.secondOrigin, apps(ctx.project), ctx.memberProduct)).status !== 403
        || (await http(ctx.secondOrigin, apps(ctx.otherProject), ctx.memberProduct)).status !== 200
        || (await http(ctx.secondOrigin, projectMembers, ctx.memberAccount)).status !== 404
        || ctx.sql(`SELECT count(*) FROM project_roles WHERE project=${ctx.project} AND principal=${principal} AND customer_managed`) !== '0'
        || (await accept(ctx.secondOrigin, ctx.memberAccount, pendingInvite.token)).status !== 404
        || ctx.sql(`SELECT count(*) FROM workload_log_grants WHERE project=${ctx.project} AND principal=${principal}`) !== '0'
        || ctx.sql(`SELECT request_id FROM workspace_membership_audit WHERE workspace=${ctx.workspace}
                       AND target=${principal} AND action='workspace.member.revoked'`) !== response.headers.get('x-request-id')) {
      throw new Error('Revocation leaked workspace grants, reopened via an old invite, or changed another workspace');
    }
    const fresh = await createInvite();
    if ((await accept(ctx.secondOrigin, ctx.memberAccount, fresh.token)).status !== 200
        || (await http(ctx.secondOrigin, apps(ctx.project), ctx.memberProduct)).status !== 200
        || (await http(ctx.secondOrigin, apps(ctx.project), ctx.memberProduct, 'POST', { name: 'must-deny', image }, 'rejoin-viewer')).status !== 403) {
      throw new Error('A fresh viewer invitation restored an old deployer grant or failed to restore membership');
    }

    const roles = `${workspaces}/${ctx.workspace}/roles`;
    const otherRoles = `${workspaces}/${ctx.otherWorkspace}/roles`;
    const catalog = asRecord(await (await http(ctx.firstOrigin, roles, ctx.ownerAccount)).json());
    const presets = Array.isArray(catalog.predefined) ? catalog.predefined.map(value => {
      const { id, name } = asRecord(value);
      return [id, name];
    }) : [];
    if (JSON.stringify(presets) !== JSON.stringify([['viewer', 'Reader'], ['operator', 'Writer'], ['deployer', 'Admin'], ['owner', 'Owner']])
        || (await http(ctx.secondOrigin, roles, ctx.memberAccount)).status !== 404
        || (await http(ctx.secondOrigin, roles, ctx.memberAccount, 'POST', { name: 'Unauthorized', permissions: ['apps.read'] })).status !== 404
        || (await http(ctx.firstOrigin, roles, ctx.ownerAccount, 'POST', { name: 'Bad', permissions: ['workspace.roles.update'] })).status !== 400
        || (await http(ctx.firstOrigin, roles, ctx.ownerAccount, 'POST', { name: 'Bad', permissions: ['apps.read', 'apps.read'] })).status !== 400) {
      throw new Error('Workspace role presets, ownership check or permission validation did not match');
    }
    const definition = { name: 'App reader', permissions: ['apps.read'] };
    const roleResponse = await http(ctx.firstOrigin, roles, ctx.ownerAccount, 'POST', definition);
    const roleBody = asRecord(await roleResponse.json());
    const customRole = typedId(roleBody.id);
    const otherRoleResponse = await http(ctx.secondOrigin, otherRoles, ctx.memberAccount, 'POST', definition);
    const otherRole = typedId(asRecord(await otherRoleResponse.json()).id);
    const memberRole = `${members}/${principal}/role`;
    if (roleResponse.status !== 201 || roleBody.revision !== 1 || otherRoleResponse.status !== 201
        || (await http(ctx.firstOrigin, roles, ctx.ownerAccount, 'POST', { ...definition, name: 'APP READER' })).status !== 409
        || (await http(ctx.firstOrigin, `${roles}/${otherRole}`, ctx.ownerAccount, 'PUT', { ...definition, expectedRevision: 1 })).status !== 404
        || (await http(ctx.firstOrigin, invitations, ctx.ownerAccount, 'POST',
          { email: 'stranger@example.invalid', role: otherRole, roleRevision: 1 })).status !== 404
        || (await http(ctx.firstOrigin, memberRole, ctx.ownerAccount, 'PUT', { role: otherRole, roleRevision: 1 })).status !== 404
        || (await http(ctx.firstOrigin, memberRole, ctx.ownerAccount, 'PUT', { role: customRole, roleRevision: 1 })).status !== 204) {
      throw new Error('Custom roles failed ownership, revision or cross-workspace checks');
    }
    const pinnedReply = await http(ctx.firstOrigin, invitations, ctx.ownerAccount, 'POST',
      { email: 'stranger@example.invalid', role: customRole, roleRevision: 1 });
    const pinned = asRecord(await pinnedReply.json()).token;
    if (pinnedReply.status !== 201 || typeof pinned !== 'string') throw new Error('Could not pin a custom role in an invitation');

    let roleWatchReady = false;
    const roleWatch = watched.watch({ project: projectId(ctx.project), operation: operationId(operation) },
      () => { roleWatchReady = true; }, AbortSignal.timeout(8_000)).then(() => null, (error: unknown) => error);
    await ctx.until('role-based operation watch on replica B', () => roleWatchReady);
    const roleUrl = `${roles}/${customRole}`;
    const changed = await http(ctx.firstOrigin, roleUrl, ctx.ownerAccount, 'PUT',
      { name: 'App updater', permissions: ['apps.update'], expectedRevision: 1 });
    if (changed.status !== 200 || asRecord(await changed.json()).revision !== 2
        || (await http(ctx.firstOrigin, roleUrl, ctx.ownerAccount, 'PUT', { ...definition, expectedRevision: 1 })).status !== 412
        || (await accept(ctx.secondOrigin, stranger, pinned)).status !== 404) {
      throw new Error('Role edit did not increment the revision or invalidate an old revision');
    }
    const updatedInvite = await http(ctx.firstOrigin, invitations, ctx.ownerAccount, 'POST',
      { email: 'stranger@example.invalid', role: customRole, roleRevision: 2 });
    const updatedToken = asRecord(await updatedInvite.json()).token;
    if (updatedInvite.status !== 201 || typeof updatedToken !== 'string') {
      throw new Error('Could not invite with the current role revision');
    }
    const updatedJoin = await accept(ctx.secondOrigin, stranger, updatedToken);
    const updatedMember = asRecord(await updatedJoin.json());
    if (updatedJoin.status !== 200 || updatedMember.role !== customRole) {
      throw new Error('A current custom-role invitation did not assign the selected role');
    }
    const roleOutcome = await roleWatch;
    if (!(roleOutcome instanceof CloudError) || roleOutcome.failure.code !== FailureCode.FORBIDDEN
        || (await http(ctx.secondOrigin, apps(ctx.project), ctx.memberProduct)).status !== 403) {
      throw new Error('Role permission removal did not affect a live stream or read');
    }
    ctx.sql(`UPDATE operations SET state=3 WHERE id=${operation};
      UPDATE apps SET state=2,observed_generation=1 WHERE project=${ctx.project} AND id=${appId}`);
    const mutate = (method: 'PUT' | 'DELETE', version: number) => fetch(
      `${ctx.secondOrigin}${apps(ctx.project)}/${appId}`, {
        method, headers: { authorization: `Bearer ${ctx.memberProduct}`, 'content-type': 'application/json',
          'if-match': `"${version}"`, 'idempotency-key': `role-${method}-${version}` },
        ...(method === 'PUT' ? { body: JSON.stringify({ image, replicas: 2 }) } : {}),
      });
    if ((await mutate('PUT', 1)).status !== 202 || (await mutate('DELETE', 2)).status !== 403) {
      throw new Error('An update-only role could not update or could delete');
    }
    if ((await http(ctx.firstOrigin, `${roleUrl}?expectedRevision=2`, ctx.ownerAccount, 'DELETE')).status !== 204
        || (await mutate('PUT', 2)).status !== 403
        || (await http(ctx.firstOrigin, memberRole, ctx.ownerAccount, 'PUT', { role: customRole, roleRevision: 3 })).status !== 404) {
      throw new Error('A disabled role still granted access or accepted reassignment');
    }
    ctx.sql(`INSERT INTO project_roles (project,principal,role) VALUES (${ctx.project},${principal},'viewer')`);
    if ((await http(ctx.secondOrigin, apps(ctx.project), ctx.memberProduct)).status !== 200
        || (await mutate('PUT', 2)).status !== 403) {
      throw new Error('Disabling a custom role invalidated an independent project grant or restored workspace update access');
    }
    if (ctx.sql(`SELECT count(*) FROM workspace_role_audit WHERE workspace=${ctx.workspace} AND role=${customRole}`) !== '3') {
      throw new Error('Role lifecycle audit was incomplete');
    }

    const owner = typedId(ctx.sql(`SELECT principal FROM workspace_memberships WHERE workspace=${ctx.workspace}
      AND role='owner' AND revoked_at IS NULL`));
    const assignRole = (origin: string, account: string, member: string, role: string) =>
      http(origin, `${members}/${member}/role`, account, 'PUT', { role });
    const remove = (origin: string, account: string, member: string) =>
      http(origin, `${members}/${member}`, account, 'DELETE');
    if ((await assignRole(ctx.firstOrigin, ctx.ownerAccount, owner, 'viewer')).status !== 409
        || (await remove(ctx.firstOrigin, ctx.ownerAccount, owner)).status !== 409
        || (await assignRole(ctx.secondOrigin, ctx.memberAccount, principal, 'owner')).status !== 404
        || (await http(ctx.firstOrigin, invitations, ctx.ownerAccount, 'POST', { email: 'stranger@example.invalid', role: 'owner' })).status !== 400) {
      throw new Error('Owner promotion, protected invitations or last-owner checks failed');
    }

    if ((await assignRole(ctx.firstOrigin, ctx.ownerAccount, principal, 'owner')).status !== 204
        || (await http(ctx.secondOrigin, members, ctx.memberAccount)).status !== 200
        || (await http(ctx.secondOrigin, roles, ctx.memberAccount, 'POST', { ...definition, name: 'Created by co-owner' })).status !== 201
        || (await assignRole(ctx.secondOrigin, ctx.memberAccount, owner, 'viewer')).status !== 409
        || (await http(ctx.firstOrigin, roles, ctx.ownerAccount)).status !== 200
        || (await http(ctx.firstOrigin, apps(ctx.project), ctx.ownerProduct)).status !== 200) {
      throw new Error('Co-owner authority or founder demotion failed');
    }
    const otherMember = typedId(updatedMember.principal);
    if ((await assignRole(ctx.secondOrigin, ctx.memberAccount, otherMember, 'owner')).status !== 204
        || (await remove(ctx.secondOrigin, ctx.memberAccount, owner)).status !== 409
        || (await http(ctx.firstOrigin, apps(ctx.project), ctx.ownerProduct)).status !== 200) {
      throw new Error('The personal account owner could be removed without a transfer');
    }
    const defaultReply = await http(ctx.firstOrigin, '/v1/account/personal-workspace', ctx.ownerAccount, 'POST');
    const replacement = asRecord(await defaultReply.json());
    if (defaultReply.status !== 200 || replacement.workspace !== ctx.workspace || replacement.project !== ctx.project) {
      throw new Error('The owning account lost its default workspace association');
    }

    const race = await Promise.all([
      remove(ctx.firstOrigin, ctx.memberAccount, otherMember),
      remove(ctx.secondOrigin, stranger, principal),
    ]);
    if (race.map(reply => reply.status).sort().join(',') !== '204,404') {
      throw new Error('Concurrent cross-removal did not recheck ownership under the workspace lock');
    }
    const remaining = race[0]?.status === 204 ? principal : otherMember;
    const remainingAccount = remaining === principal ? ctx.memberAccount : stranger;
    const remainingProduct = remaining === principal ? ctx.memberProduct : ctx.issuer.token('workspace-invite-stranger', apiAudience);
    const activeOwners = ctx.sql(`SELECT principal FROM workspace_memberships WHERE workspace=${ctx.workspace}
                  AND role='owner' AND revoked_at IS NULL`).split('\n');
    if (activeOwners.length !== 2 || !activeOwners.includes(owner) || !activeOwners.includes(remaining)
        || (await remove(ctx.firstOrigin, remainingAccount, owner)).status !== 409) {
      throw new Error('The workspace did not retain its personal owner and the surviving co-owner');
    }
    const originalApp = await http(ctx.secondOrigin, `${apps(ctx.project)}/${appId}`, remainingProduct);
    if (originalApp.status !== 200 || asRecord(asRecord(await originalApp.json()).id).value !== appId) {
      throw new Error('Changing ownership did not preserve the original project and app');
    }
  } finally {
    watched.close();
  }
}
