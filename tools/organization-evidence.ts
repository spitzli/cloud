import { asRecord } from '../tests/client';

type Fixture = {
  firstOrigin: string;
  secondOrigin: string;
  ownerAccount: string;
  memberAccount: string;
  ownerProduct: string;
  memberProduct: string;
  sql: (query: string) => string;
};

function key(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value)) throw new Error('Invalid organization evidence ID');
  return value;
}

export async function testOrganizations(ctx: Fixture) {
  const orgs = '/v1/account/organizations';
  const workspaces = '/v1/account/workspaces';
  const accept = '/v1/account/organization-invitations/accept';
  const call = (path: string, token: string, method = 'GET', body?: unknown, replica = ctx.firstOrigin) =>
    fetch(replica + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const result = async (response: Response, expected: number, label: string) => {
    if (response.status !== expected) throw new Error(`${label}: expected HTTP ${expected}, got ${response.status}`);
    return expected === 204 ? {} : asRecord(await response.json());
  };
  const tracked = async (reply: Response) => {
    const body = await result(reply, 201, 'create organization');
    if (!/^[0-9a-f]{32}$/.test(reply.headers.get('x-request-id') ?? '')) {
      throw new Error('Organization creation did not return a correlated request');
    }
    return key(body.id);
  };
  const listIds = (value: unknown) => Array.isArray(value) ? value.map(item => key(asRecord(item).id)) : [];
  const first = await tracked(await call(orgs, ctx.ownerAccount, 'POST', {name:'North team', slug:'evidence-north'}));
  const second = await tracked(await call(orgs, ctx.memberAccount, 'POST', {name:'South team', slug:'evidence-south'}));
  await result(await call(`${orgs}/${first}`, ctx.memberAccount), 404, 'foreign organization');
  await result(await call(orgs, ctx.ownerProduct, 'POST', {name:'Denied', slug:'denied'}), 401, 'product token cannot create an organization');
  const firstInvite = await result(await call(`${orgs}/${first}/invitations`, ctx.ownerAccount, 'POST', {
    email:'workspace-second@example.invalid',role:'owner',
  }), 201, 'organization invitation');
  await result(await call(accept, ctx.ownerAccount, 'POST', {token:firstInvite.token}), 404, 'wrong organization invite email');
  const attempts = await Promise.all([ctx.firstOrigin,ctx.secondOrigin].map(replica =>
    call(accept, ctx.memberAccount, 'POST', {token:firstInvite.token}, replica)));
  if (attempts.map(item => item.status).sort().join(',') !== '200,404') {
    throw new Error('Organization invitation was not single use across replicas');
  }
  const secondInvite = await result(await call(`${orgs}/${second}/invitations`, ctx.memberAccount, 'POST', {
    email:'workspace-first@example.invalid',role:'member',
  }), 201, 'another organization invitation');
  await result(await call(accept, ctx.ownerAccount, 'POST', {token:secondInvite.token}, ctx.secondOrigin), 200, 'join another organization');
  for (const token of [ctx.ownerAccount, ctx.memberAccount]) {
    const organizations = await result(await call(orgs, token), 200, 'organization list');
    if (![first, second].every(id => listIds(organizations.items).includes(id))) throw new Error('Account lost its other organization');
  }
  await result(await call(`${orgs}/${second}/workspaces`, ctx.ownerAccount, 'POST', {name:'Denied'}), 404, 'ordinary org member cannot create workspace');
  const organizationWorkspace = key((await result(await call(`${orgs}/${first}/workspaces`, ctx.ownerAccount, 'POST', {name:'Team services'}), 201, 'organization workspace')).id);
  await result(await call(`${orgs}/${first}`, ctx.ownerAccount, 'DELETE'), 409, 'cannot archive owning organization');
  const organizationProjects = await result(await call(`${workspaces}/${organizationWorkspace}/projects`, ctx.memberAccount), 200, 'org owner can administer empty workspace');
  if (listIds(organizationProjects.items).length !== 0) throw new Error('Workspace should start empty');
  const personalWorkspace = key((await result(await call(workspaces, ctx.ownerAccount, 'POST', {name:'My experiments'}), 201, 'personal workspace while in two organizations')).id);
  const own = await result(await call(workspaces, ctx.ownerAccount, 'GET', undefined, ctx.secondOrigin), 200, 'workspace catalog');
  if (!Array.isArray(own.items) || !own.items.some(item => {
    const row = asRecord(item);
    return row.id === organizationWorkspace && row.organizationId === first && row.personal === false;
  }) || !own.items.some(item => {
    const row = asRecord(item);
    return row.id === personalWorkspace && row.personal === true && row.organizationId === undefined;
  })) throw new Error('Workspace catalog did not preserve both ownership scopes');
  const teamProject = key((await result(await call(`${workspaces}/${organizationWorkspace}/projects`, ctx.ownerAccount, 'POST', {name:'Apps'}), 201, 'team project')).id);
  const personalProject = key((await result(await call(`${workspaces}/${personalWorkspace}/projects`, ctx.ownerAccount, 'POST', {name:'Scratch'}), 201, 'personal project')).id);
  await result(await call(`/v1/projects/${teamProject}/apps`, ctx.memberProduct), 403, 'organization owner does not gain project data implicitly');
  await result(await call(`/v1/projects/${personalProject}/apps`, ctx.memberProduct), 403, 'no access to another account workspace');
  await result(await call(`/v1/projects/${teamProject}/apps`, ctx.ownerProduct), 200, 'workspace owner reads its project');
  await result(await call(`/v1/projects/${personalProject}/apps`, ctx.ownerProduct), 200, 'account owner can use another project');
  await result(await call(`${workspaces}/${personalWorkspace}/projects`, ctx.memberAccount), 404, 'another account workspace hidden');
  const adminCount = ctx.sql(`SELECT count(*) FROM organization_audit WHERE organization=${first} AND request_id IS NOT NULL`);
  if (Number(adminCount) < 4) throw new Error('Organization audit was incomplete');
}
