import assert from 'node:assert/strict';
import { asRecord } from '../tests/client';

type Context = {
  firstOrigin: string;
  secondOrigin: string;
  ownerAccount: string;
  memberAccount: string;
  ownerProduct: string;
  workspace: string;
  otherWorkspace: string;
  sql(query: string): string;
};

function snowflake(value: unknown): string {
  assert(typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value));
  return value;
}

function requestId(response: Response): string {
  const request = response.headers.get('x-request-id');
  assert(request && /^[0-9a-f]{32}$/.test(request));
  return request;
}

export async function testWorkloadIdentity(ctx: Context) {
  const base = (workspace: string) => `/v1/account/workspaces/${workspace}/workload-identity`;
  const own = base(ctx.workspace), other = base(ctx.otherWorkspace);
  const http = (origin: string, token: string, path: string, method = 'GET', body?: object) =>
    fetch(origin + path, { method, headers: {
      authorization: `Bearer ${token}`,
      ...(body && { 'content-type': 'application/json' }),
    }, body: body && JSON.stringify(body) });
  const create = (path: string, body: object) => http(ctx.firstOrigin, ctx.ownerAccount, own + path, 'POST', body);
  async function created(response: Response) {
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    requestId(response);
    return asRecord(await response.json());
  }
  const catalog = async () => {
    const response = await http(ctx.secondOrigin, ctx.ownerAccount, own);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const value = asRecord(await response.json());
    assert.equal(value.exchangeEnabled, false);
    return value;
  };

  assert.equal((await http(ctx.secondOrigin, ctx.memberAccount, own)).status, 404);
  assert.equal((await http(ctx.secondOrigin, ctx.ownerProduct, own)).status, 401);
  assert.equal((await http(ctx.secondOrigin, ctx.memberAccount, own + '/providers', 'POST', { name: 'Foreign' })).status, 404);
  const duplicate = await Promise.all([
    create('/service-accounts', { name: 'CI Agent' }),
    http(ctx.secondOrigin, ctx.ownerAccount, own + '/service-accounts', 'POST', { name: 'ci agent' }),
  ]);
  assert.deepEqual(duplicate.map(response => response.status).sort(), [201, 409]);
  const accountResponse = duplicate.find(response => response.status === 201);
  assert(accountResponse);
  const account = snowflake((await created(accountResponse)).id);
  const provider = await created(await create('/providers', { name: 'GitHub Actions' }));
  const foreignProvider = await created(await http(
    ctx.secondOrigin, ctx.memberAccount, other + '/providers', 'POST', { name: 'GitHub Actions' },
  ));
  const providerId = snowflake(provider.id);
  const foreignProviderId = snowflake(foreignProvider.id);
  assert.equal(provider.kind, 'github-actions');
  assert.equal(provider.issuer, 'https://token.actions.githubusercontent.com');
  assert(typeof provider.audience === 'string' && /^urn:spitzli:workload:[0-9a-f]{48}$/.test(provider.audience));
  assert.notEqual(provider.audience, foreignProvider.audience);
  assert.equal((await create('/providers', { name: 'Custom issuer', issuer: 'https://other.invalid' })).status, 422);

  const bindingInput = { serviceAccount: account, provider: providerId,
    repositoryOwnerId: '23', repositoryId: '456', subject: 'repo:spitzli/demo:ref:refs/heads/main' };
  assert.equal((await create('/bindings', { ...bindingInput, provider: foreignProviderId })).status, 404);
  assert.equal((await create('/bindings', { ...bindingInput, subject: 'repo:spitzli/*' })).status, 400);
  assert.equal((await create('/bindings', { ...bindingInput, repositoryId: '0456' })).status, 400);
  const binding = snowflake((await created(await create('/bindings', bindingInput))).id);
  const directBinding = snowflake((await created(await create('/bindings', {
    ...bindingInput, subject: 'repo:spitzli/demo:ref:refs/heads/release',
  }))).id);
  assert.deepEqual((await catalog()).bindings, [
    { ...bindingInput, id: binding, active: true },
    { ...bindingInput, id: directBinding, subject: 'repo:spitzli/demo:ref:refs/heads/release', active: true },
  ]);
  async function firstProject(workspace: string, token: string) {
    const response = await http(ctx.firstOrigin, token, `/v1/account/workspaces/${workspace}/projects`);
    assert.equal(response.status, 200);
    const items = asRecord(await response.json()).items;
    assert(Array.isArray(items) && items.length > 0);
    return snowflake(asRecord(items[0]).id);
  }
  const project = await firstProject(ctx.workspace, ctx.ownerAccount);
  const foreignProject = await firstProject(ctx.otherWorkspace, ctx.memberAccount);
  const grantPath = (id: string) => own + '/bindings/' + id + '/project';
  const grant = (id: string, target: string, token: string) =>
    http(ctx.firstOrigin, token, grantPath(id), 'PUT', { project: target });
  assert.equal((await grant(binding, foreignProject, ctx.ownerAccount)).status, 404);
  assert.equal((await grant(binding, project, ctx.memberAccount)).status, 404);
  const bound = await grant(binding, project, ctx.ownerAccount);
  assert.equal(bound.status, 200);
  assert.deepEqual(await bound.json(), { project, scope: 'apps.read', active: true });
  assert.equal((await grant(binding, project, ctx.ownerAccount)).status, 200);
  const grantedCatalog = (await catalog()).bindings;
  assert(Array.isArray(grantedCatalog));
  assert.deepEqual(grantedCatalog[0], { ...bindingInput, id: binding, active: true, project, grantActive: true });
  const temporary = await grant(directBinding, project, ctx.ownerAccount);
  assert.equal(temporary.status, 200);
  const revoked = await http(ctx.secondOrigin, ctx.ownerAccount, grantPath(directBinding), 'DELETE');
  assert.equal(revoked.status, 204);
  assert.equal((await grant(directBinding, project, ctx.ownerAccount)).status, 409);
  assert.equal(ctx.sql(`SELECT count(*) FROM workload_identity_audit
    WHERE workspace=${ctx.workspace} AND request_id='${requestId(revoked)}' AND resource_kind='project-grant' AND action='disabled'`), '1');
  assert.equal((await http(ctx.secondOrigin, ctx.memberAccount, other + '/bindings/' + binding, 'DELETE')).status, 404);
  const direct = await http(ctx.secondOrigin, ctx.ownerAccount, own + '/bindings/' + directBinding, 'DELETE');
  assert.equal(direct.status, 204);
  const disabled = await http(ctx.secondOrigin, ctx.ownerAccount, own + '/providers/' + providerId, 'DELETE');
  assert.equal(disabled.status, 204);
  assert.equal((await http(ctx.secondOrigin, ctx.ownerAccount, own + '/providers/' + providerId, 'DELETE')).status, 204);
  assert.equal((await create('/bindings', bindingInput)).status, 404);
  const final = await catalog();
  assert.deepEqual(final.bindings, []);
  assert.deepEqual(final.providers, []);
  assert.equal(ctx.sql(`SELECT count(*) FROM workload_identity_audit
    WHERE workspace=${ctx.workspace} AND request_id='${requestId(disabled)}' AND action='disabled'`), '2');
  assert.equal(ctx.sql(`SELECT count(*) FROM workload_identity_audit
    WHERE workspace=${ctx.workspace} AND resource=${providerId} AND action='disabled'`), '1');
  assert.equal(ctx.sql(`SELECT kind FROM principals WHERE id=${account}`), 'service');
  assert.equal(ctx.sql(`SELECT count(*) FROM identities WHERE principal=${account}`), '0');
}
