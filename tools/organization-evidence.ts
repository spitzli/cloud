import { asRecord } from '../tests/client';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { iamClient } from '../packages/client/src/iam';
import { connectClient, Code } from '../packages/client/src/connect';
import { grpcTransport } from '../packages/client/src/node';
import { PolicyEffect, Scope } from '../packages/client/src/gen/spitzli/iam/v1/iam_pb';

type Fixture = {
  firstOrigin: string;
  secondOrigin: string;
  iamConnectOrigin: string;
  iamGrpc: string;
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
  const orgPolicy = `${orgs}/${first}/iam-policy`;
  const workspaceDeny = `${workspaces}/${organizationWorkspace}/iam-deny-policy`;
  const personalPolicy = `/v1/account/projects/${personalProject}/iam-policy`;
  const teamPolicy = `/v1/account/projects/${teamProject}/iam-policy`;
  const principal = key(ctx.sql("SELECT principal FROM identities WHERE subject='workspace-second'"));
  const memberGrant = { principal, grant: 'project.deployer' };
  const org = await result(await call(orgPolicy, ctx.ownerAccount), 200, 'read organization policy');
  const target = { scope: Scope.ORGANIZATION, id: first };
  const grpc = grpcTransport({target:ctx.iamGrpc, accessToken:() => ctx.ownerAccount, insecureLoopback:true});
  const ownerHeaders = { authorization: `Bearer ${ctx.ownerAccount}` };
  const productHeaders = { authorization: `Bearer ${ctx.ownerProduct}` };
  const connect = connectClient(ctx.iamConnectOrigin).iam;
  try {
    if ((await call(orgPolicy,ctx.ownerAccount,'GET',undefined,ctx.iamConnectOrigin)).status !== 404) {
      throw new Error('IAM REST is mounted on the REST-disabled listener');
    }
    const native = await grpc.iam.getIamPolicy({resource:target,effect:PolicyEffect.ALLOW});
    const web = await connect.getIamPolicy({resource:target,effect:PolicyEffect.ALLOW},{headers:ownerHeaders});
    if (native.etag !== org.etag || web.etag !== org.etag) throw new Error('IAM transports disagree on the policy revision');
    let rejected = false;
    try {
      await connect.getIamPolicy({resource:target,effect:PolicyEffect.ALLOW},{headers:productHeaders});
    } catch (error) {
      rejected = asRecord(error).code === Code.Unauthenticated;
    }
    if (!rejected) throw new Error('IAM RPC accepted a product token');
  } finally { grpc.close(); }

  const sdk = iamClient(ctx.secondOrigin, {accessToken: () => ctx.ownerAccount});
  if ((await sdk.getIamPolicy({scope:'organizations', id:first})).etag !== org.etag) {
    throw new Error('SDK policy ETag disagrees across replicas');
  }
  await result(await call(`${orgs}/${second}/iam-policy`, ctx.ownerAccount), 404, 'member cannot read foreign policy');
  await result(await call(orgPolicy, ctx.ownerAccount, 'PUT', {
    etag:org.etag, bindings: [{principal, grant:'owner'}],
  }), 400, 'policy cannot delegate ownership');
  const deny = await result(await call(workspaceDeny, ctx.ownerAccount), 200, 'read workspace Deny');
  const local = await result(await call(teamPolicy, ctx.ownerAccount), 200, 'read direct project policy');
  const replacements = await Promise.all([ctx.firstOrigin, ctx.secondOrigin].map(replica =>
    call(orgPolicy, ctx.ownerAccount, 'PUT', {
      etag:org.etag, bindings:[{principal, grant:'viewer'}],
    }, replica)));
  if (replacements.map(item => item.status).sort().join(',') !== '200,409') {
    throw new Error('Exactly one concurrent IAM replacement must succeed');
  }
  await result(await call(`/v1/projects/${teamProject}/apps`, ctx.memberProduct, 'GET', undefined, ctx.secondOrigin),
    200, 'organization policy grants inherited app access across replicas');
  await result(await call(`/v1/projects/${personalProject}/apps`, ctx.memberProduct), 403, 'organization grant stops at tenant boundary');
  const direct = {resource:{scope:Scope.PROJECT,id:teamProject},effect:PolicyEffect.ALLOW,
    policy:{etag:String(local.etag),bindings:[memberGrant]}};
  await connect.setIamPolicy(direct,{headers:ownerHeaders});
  let stale = false;
  try { await connect.setIamPolicy(direct,{headers:ownerHeaders}); }
  catch (error) { stale = asRecord(error).code === Code.Aborted; }
  if (!stale) throw new Error('IAM RPC did not map an ETag conflict to ABORTED');
  const serviceAccount=key((await result(await call(
    `/v1/account/workspaces/${organizationWorkspace}/workload-identity/service-accounts`, ctx.ownerAccount,'POST',
    {name:'Native impersonation fixture'},
  ),201,'create an impersonatable service account')).id);
  const scope={workspace:organizationWorkspace,project:teamProject,serviceAccount};
  const policy=await connect.getIamPolicy({resource:direct.resource,effect:PolicyEffect.ALLOW},{headers:ownerHeaders});
  await connect.setIamPolicy({
    ...direct,policy:{etag:policy.etag,bindings:[...policy.bindings,{principal:serviceAccount,grant:'project.reader'}]},
  },{headers:ownerHeaders});
  const ownerPrincipal=key(ctx.sql("SELECT principal FROM identities WHERE subject='workspace-first'"));
  const request={target:scope,scopes:['apps.read'],audience:'spitzli.workload.apps'};
  const rejected = async (operation: Promise<unknown>, code: Code) => {
    try { await operation; } catch (error) { if (asRecord(error).code === code) return; }
    throw new Error(`IAM operation should reject with Connect code ${code}`);
  };
  await rejected(connect.generateServiceAccountAccessToken(request,{headers:ownerHeaders}),Code.NotFound);
  await connect.setServiceAccountImpersonator({
    target:scope,principal:ownerPrincipal,expiresAt:BigInt(Math.floor(Date.now()/1000)+300),enabled:true,
  },{headers:ownerHeaders});
  await rejected(connect.generateServiceAccountAccessToken({...request,audience:'foreign'},{headers:ownerHeaders}),Code.InvalidArgument);
  const token=await connect.generateServiceAccountAccessToken(request,{headers:ownerHeaders});
  if (!token.accessToken.startsWith('sat1_') || token.expiresIn<1n || token.expiresIn>120n) {
    throw new Error('Invalid bounded impersonation credential');
  }
  const impersonated={authorization:`Bearer ${token.accessToken}`};
  await connect.listServiceAccountApps({project:teamProject},{headers:impersonated});
  await rejected(connect.listServiceAccountApps({project:personalProject},{headers:impersonated}),Code.Unauthenticated);
  await rejected(connect.getIamPolicy({resource:target,effect:PolicyEffect.ALLOW},{headers:impersonated}),Code.Unauthenticated);
  await connect.setServiceAccountImpersonator({
    target:scope,principal:ownerPrincipal,enabled:false,
  },{headers:ownerHeaders});
  await rejected(connect.listServiceAccountApps({project:teamProject},{headers:impersonated}),Code.Unauthenticated);
  await connect.setServiceAccountImpersonator({
    target:scope,principal:ownerPrincipal,expiresAt:BigInt(Math.floor(Date.now()/1000)+300),enabled:true,
  },{headers:ownerHeaders});
  await rejected(connect.listServiceAccountApps({project:teamProject},{headers:impersonated}),Code.Unauthenticated);


  const effective = `/v1/account/projects/${teamProject}/test-iam-permissions`;
  const ancestorReply = await call(`/v1/account/projects/${teamProject}/iam-inherited-policies`, ctx.ownerAccount);
  if (!ancestorReply.ok) throw new Error(`ancestor policy discovery returned ${ancestorReply.status}`);
  const ancestorPolicies: unknown = await ancestorReply.json();
  if (!Array.isArray(ancestorPolicies) || !ancestorPolicies.some(item => asRecord(item).resourceId === first)) {
    throw new Error('inherited IAM did not identify organization source');
  }
  const policyProjects = "/v1/account/iam-projects";
  const visible = await result(await call(policyProjects, ctx.memberAccount), 200, 'policy project discovery');
  if (listIds(visible.items).join(',') !== teamProject) throw new Error('policy project list exposed another tenant');

  const actions = { permissions:['apps.read','apps.deploy','apps.delete'] };
  const before = await result(await call(effective, ctx.memberAccount, 'POST', actions, ctx.secondOrigin), 200, 'effective project allow');
  if (JSON.stringify(before.permissions)!=='["apps.deploy","apps.read"]') throw new Error('Direct and inherited IAM grants disagree');
  const blocked = await result(await call(workspaceDeny, ctx.ownerAccount, 'PUT', {
    etag:deny.etag, bindings:[{principal, grant:'apps.deploy'}, {principal, grant:'apps.read'}],
  }), 200, 'inherited workspace Deny');
  const after = await result(await call(effective, ctx.memberAccount, 'POST', actions, ctx.secondOrigin), 200, 'Deny overrides direct and inherited Allow');
  if (JSON.stringify(after.permissions)!=='[]') throw new Error('Deny lost against Allow');
  const explanation = await result(await call(`/v1/account/projects/${teamProject}/explain-iam-access`,
    ctx.memberAccount,'POST',{permissions:['apps.deploy','apps.delete']},ctx.secondOrigin),200,'explain active decision');
  if (!Array.isArray(explanation.decisions) ||
      !explanation.decisions.some(item => asRecord(item).permission==='apps.deploy' && asRecord(item).reason==='deny_policy') ||
      !explanation.decisions.some(item => asRecord(item).permission==='apps.delete' && asRecord(item).reason==='no_grant')) {
    throw new Error('IAM explanation did not distinguish Deny from an absent Allow');
  }

  const hidden = await result(await call(policyProjects, ctx.memberAccount, 'GET', undefined, ctx.secondOrigin),
    200, 'Deny also filters project discovery');
  if (listIds(hidden.items).length !== 0 || hidden.nextCursor !== undefined) throw new Error('Deny leaked a project in discovery');

  await result(await call(`/v1/projects/${teamProject}/apps`, ctx.memberProduct, 'GET', undefined, ctx.secondOrigin),
    403, 'inherited Deny blocks the app API');
  await result(await call(workspaceDeny, ctx.ownerAccount, 'PUT', {etag:blocked.etag, bindings:[]}), 200, 'clear workspace Deny');
  const personal = await result(await call(personalPolicy, ctx.ownerAccount), 200, 'read personal project policy');
  const expired = await result(await call(personalPolicy, ctx.ownerAccount, 'PUT', {
    etag:personal.etag, bindings:[{principal, grant:'project.reader', expiresAt:1}],
  }), 200, 'set expired direct binding');
  await result(await call(`/v1/projects/${personalProject}/apps`, ctx.memberProduct), 403, 'expired direct grant has no effect');
  await result(await call(personalPolicy, ctx.ownerAccount, 'PUT', {
    etag:expired.etag, bindings:[{principal, grant:'project.reader', tag:{key:'environment',value:'staging'}}],
  }), 200, 'grant direct project access with a tag condition');
  await result(await call(`/v1/projects/${personalProject}/apps`, ctx.memberProduct),403,'Allow condition fails on missing tag');
  const tagsPath = `/v1/account/projects/${personalProject}/iam-tags`;
  const tags=await result(await call(tagsPath,ctx.ownerAccount),200,'read project tag revision');
  await result(await call(tagsPath,ctx.memberAccount,'PUT',{etag:tags.etag,tags:{environment:'staging'}}),404,
    'principal cannot alter their own access by setting tags');
  await result(await call(tagsPath,ctx.ownerAccount,'PUT',{etag:tags.etag,tags:{environment:'staging'}}),200,
    'owner sets an authorization tag');
  await result(await call(tagsPath,ctx.ownerAccount,'PUT',{etag:tags.etag,tags:{environment:'prod'}}),409,
    'old tag ETag rejected');
  await result(await call(`/v1/projects/${personalProject}/apps`, ctx.memberProduct, 'GET', undefined, ctx.secondOrigin),
    200, 'direct project-only grant works');
  await result(await call(`${workspaces}/${personalWorkspace}/projects`, ctx.memberAccount), 404,
    'project-only access does not expose its workspace catalog');
  const policyAudit = ctx.sql(`SELECT count(*) FROM iam_policy_audit WHERE resource IN (${first},${organizationWorkspace},${teamProject},${personalProject})`);
  if (Number(policyAudit)!==7) throw new Error(`Unexpected IAM policy audit count: ${policyAudit}`);
  const rolesPath = `${orgs}/${first}/iam-roles`;
  const custom = await result(await call(rolesPath,ctx.ownerAccount,'POST',{
    title:'Deployment tester', permissions:['apps.delete'],
  }),201,'create an organization custom role');
  const customId = String(custom.id);
  if (!/^custom\.[1-9][0-9]{0,18}$/.test(customId)) throw new Error('invalid custom role ID');
  const source = await result(await call(orgPolicy,ctx.ownerAccount),200,'read active policy for custom role');
  await result(await call(personalPolicy,ctx.ownerAccount,'PUT',{
    etag:(await result(await call(personalPolicy,ctx.ownerAccount),200,'read personal policy before custom role attempt')).etag,
    bindings:[{principal,grant:customId}],
  }),400,'custom role cannot cross its owning organization');
  await result(await call(orgPolicy,ctx.ownerAccount,'PUT',{
    etag:source.etag, bindings:[{principal,grant:'viewer'},{principal,grant:customId}],
  }),200,'bind custom role on organization');
  const customEffective = await result(await call(effective,ctx.memberAccount,'POST',actions,ctx.secondOrigin),200,'effective custom role');
  if (!Array.isArray(customEffective.permissions) || !customEffective.permissions.includes('apps.delete')) {
    throw new Error('custom role did not grant its own permission');
  }
  await result(await call(rolesPath+'/'+customId,ctx.ownerAccount,'PUT',{
    title:custom.title, permissions:[], disabled:true, revision:custom.revision,
  }),200,'disable custom role');
  const customRevoked = await result(await call(effective,ctx.memberAccount,'POST',actions,ctx.secondOrigin),200,'disabled role revoke visible');
  if (!Array.isArray(customRevoked.permissions) || customRevoked.permissions.includes('apps.delete')) {
    throw new Error('disabled custom role still grants permissions');
  }
  const groups = `${orgs}/${first}/iam-groups`;
  const group = await result(await call(groups, ctx.ownerAccount,'POST',{name:'Operators'}), 201, 'create an IAM group');
  const groupId = key(group.id);
  const populated = await result(await call(`${groups}/${groupId}`, ctx.ownerAccount,'PUT', {
    etag:group.etag, members:[principal],
  }), 200, 'add group member with ETag');
  const activeOrg = await result(await call(orgPolicy, ctx.ownerAccount), 200, 'read active organization policy');
  await result(await call(orgPolicy, ctx.ownerAccount,'PUT',{
    etag:activeOrg.etag, bindings:[{principal,grant:'viewer'},{principal:groupId,grant:'deployer'}],
  }), 200, 'grant role to organization-scoped group');
  const groupEffective = await result(await call(effective, ctx.memberAccount,'POST',actions,ctx.secondOrigin),200,'authorization through group');
  if (!Array.isArray(groupEffective.permissions) || !groupEffective.permissions.includes('apps.delete')) {
    throw new Error('inherited group did not grant its catalog permission');
  }
  const personalActive = await result(await call(personalPolicy, ctx.ownerAccount),200,'read active personal policy');
  await result(await call(personalPolicy, ctx.ownerAccount,'PUT',{
    etag:personalActive.etag,bindings:[{principal:groupId,grant:'viewer'}],
  }),400,'organization group cannot be bound outside its organization');
  await result(await call(`${groups}/${groupId}`, ctx.ownerAccount,'PUT',{
    etag:group.etag,members:[],
  }),409,'stale group update');
  await result(await call(`${groups}/${groupId}`, ctx.ownerAccount,'PUT',{
    etag:populated.etag,members:[],
  }),200,'remove group membership');
  const groupRevoked = await result(await call(effective,ctx.memberAccount,'POST',actions,ctx.secondOrigin),200,'group revoke visible on second replica');
  if (!Array.isArray(groupRevoked.permissions) || groupRevoked.permissions.includes('apps.delete')) {
    throw new Error('group-granted app access survived revocation');
  }
  await result(await call(`${orgs}/${first}/members/${principal}`, ctx.ownerAccount, 'DELETE'), 204, 'remove organization membership');
  await result(await call(`/v1/projects/${teamProject}/apps`, ctx.memberProduct, 'GET', undefined, ctx.secondOrigin),
    403, 'organization offboarding removes all related policy grants');
  await result(await call(`/v1/projects/${personalProject}/apps`, ctx.memberProduct),
    200, 'organization offboarding preserves access to a different root');
  const memberHeaders = {authorization:`Bearer ${ctx.memberAccount}`};
  const membershipInvitation = await result(await call(`${workspaces}/${personalWorkspace}/invitations`,
    ctx.ownerAccount,'POST',{email:'workspace-second@example.invalid',role:'viewer'}),201,'invite a bounded delegate');
  await result(await call('/v1/account/workspace-invitations/accept',ctx.memberAccount,'POST',
    {token:membershipInvitation.token}),200,'delegate joins the workspace');
  await connect.setProjectPolicyDelegate({
    project:personalProject,principal,expiresAt:BigInt(Math.floor(Date.now()/1000)+300),
  },{headers:ownerHeaders});
  await rejected(connect.getIamPolicy({resource:{scope:Scope.PROJECT,id:personalProject},effect:PolicyEffect.ALLOW},
    {headers:memberHeaders}),Code.NotFound);
  const delegated=await connect.getDelegatedProjectPolicy({project:personalProject},{headers:memberHeaders});
  if (delegated.bindings.length!==0) throw new Error('Delegate could see an owner binding');
  const binding={project:personalProject,principal:ownerPrincipal,role:'project.deployer',
    etag:delegated.etag,expiresAt:BigInt(Math.floor(Date.now()/1000)+120)};
  await rejected(connect.changeDelegatedProjectBinding({...binding,principal},{headers:memberHeaders}),Code.InvalidArgument);
  await rejected(connect.changeDelegatedProjectBinding({...binding,role:'project.admin'},{headers:memberHeaders}),Code.InvalidArgument);
  const edited=await connect.changeDelegatedProjectBinding(binding,{headers:memberHeaders});
  if (edited.bindings.length!==1 || edited.bindings[0]?.grant!=='project.deployer') {
    throw new Error('Delegate could not write a bounded grant');
  }
  await rejected(connect.changeDelegatedProjectBinding(binding,{headers:memberHeaders}),Code.Aborted);
  await connect.setProjectPolicyDelegate({project:personalProject,principal},{headers:ownerHeaders});
  await rejected(connect.getDelegatedProjectPolicy({project:personalProject},{headers:memberHeaders}),Code.NotFound);
  const afterDelegation=await connect.getIamPolicy({resource:{scope:Scope.PROJECT,id:personalProject},effect:PolicyEffect.ALLOW},
    {headers:ownerHeaders});
  if (afterDelegation.bindings.length!==1 || afterDelegation.bindings[0]?.grant!=='project.reader') {
    throw new Error('Delegate revocation did not preserve the owner policy exactly');
  }
  const directory = mkdtempSync(resolve(tmpdir(), 'spitzli-iam-cli-'));
  const tokenFile = resolve(directory, 'account.token');
  try {
    writeFileSync(tokenFile, ctx.memberAccount, { mode: 0o600 });
    // The test issuer must stay able to answer the Core UserInfo request.
    const child = Bun.spawn([
      resolve('target/debug/spitzli'), '--endpoint', `http://${ctx.iamGrpc}`, '--token-file', tokenFile,
      '--output', 'json', 'iam', 'explain', personalProject, 'apps.read', 'apps.delete',
    ], { stdout: 'pipe', stderr: 'pipe' });
    const [exit, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    if (exit !== 0) throw new Error(`CLI IAM explanation failed with exit code ${exit}`);
    const decisions = asRecord(JSON.parse(stdout)).decisions;
    if (!Array.isArray(decisions) || !decisions.some(item => asRecord(item).permission === 'apps.read' && asRecord(item).allowed === true)) {
      throw new Error('CLI IAM explanation returned the wrong decision');
    }
  } finally {
    unlinkSync(tokenFile);
    rmdirSync(directory);
  }
  console.log('sandbox: hierarchical IAM, ETags, Conditions, Deny, groups, custom roles, SDK and CLI passed');
  const adminCount = ctx.sql(`SELECT count(*) FROM organization_audit WHERE organization=${first} AND request_id IS NOT NULL`);
  if (Number(adminCount) < 4) throw new Error('Organization audit was incomplete');
}
