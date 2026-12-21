import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createConsole } from '../apps/console/server';
import { createOperator } from '../apps/operator/server';
import { challenge, type ConsoleConfig, type Fetch } from '../apps/console/auth';
import { asRecord } from '../tests/client';

type Surface = (request: Request) => Promise<Response>;
type Context = {
  issuer: string;
  operatorOrigin: string;
  core: string;
  operatorClient: string;
  operatorAudience: string;
  operatorToken: string;
  staffAccountToken: string;
  accountClient: string;
  accountAudience: string;
  registrationOrganization: string;
  customer: string;
  unverified: string;
  otherOrganization: string;
};

function cookie(response: Response, prefix: string) {
  const found = response.headers.getSetCookie().find(value => value.startsWith(prefix));
  assert(found);
  return found.split(';')[0]!;
}

function mockOAuth(config: ConsoleConfig, client: string, originPath: string, initialToken: string) {
  let token = initialToken;
  let challengeSent = '';
  const fetcher: Fetch = (url, init) => {
    if (url === `${config.issuer}/.well-known/openid-configuration`) {
      return Promise.resolve(Response.json({
        issuer: config.issuer, authorization_endpoint: `${config.issuer}/authorize`, token_endpoint: `${config.issuer}/token`,
      }));
    }
    if (url === `${config.issuer}/token`) {
      assert(init?.body instanceof URLSearchParams);
      assert.equal(init.body.get('client_id'), client);
      assert.equal(init.body.get('redirect_uri'), config.origin + originPath);
      assert.equal(challenge(init.body.get('code_verifier') ?? ''), challengeSent);
      return Promise.resolve(Response.json({ token_type: 'Bearer', access_token: token, expires_in: 300 }));
    }
    return fetch(url, init);
  };
  return {
    fetcher, token: (next: string) => { token = next; },
    seenAuthorize: (location: string | null) => {
      assert(location);
      const request = new URL(location);
      assert.equal(request.origin, config.issuer);
      assert.equal(request.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(request.searchParams.get('client_id'), client);
      challengeSent = request.searchParams.get('code_challenge') ?? '';
      return request;
    },
  };
}

async function callback(surface: Surface, origin: string, path: string, state: string | null, authorizationCookie: string) {
  assert(state);
  return surface(new Request(`${origin}${path}?code=fixture-code&state=${encodeURIComponent(state)}`, { headers: { cookie: authorizationCookie } }));
}

export async function testOnboarding(ctx: Context) {
  const base = { issuer: ctx.issuer, key: randomBytes(32), bind: '127.0.0.1', port: 3000 };
  const staff = { ...base, origin: 'https://ops.fixture.test', coreOrigin: ctx.operatorOrigin,
    clientId: ctx.operatorClient, scopes: `openid email audience:${ctx.operatorAudience}` };
  const staffFlow = mockOAuth(staff, ctx.operatorClient, '/api/auth/callback', ctx.operatorToken);
  const operator = createOperator(staff, staffFlow.fetcher);
  assert.equal((await operator(new Request(staff.origin + '/setup'))).status, 303);
  const anonymousDocs = await operator(new Request(staff.origin + '/docs'));
  assert.equal(anonymousDocs.status, 303);
  assert.equal(anonymousDocs.headers.get('location'), '/login?next=docs');
  const anonymousSpec = await operator(new Request(staff.origin + '/docs/openapi.json'));
  assert.equal(anonymousSpec.status, 401);
  assert.equal(await anonymousSpec.text(), '');
  const started = await operator(new Request(staff.origin + '/login?next=docs'));
  const requested = staffFlow.seenAuthorize(started.headers.get('location'));
  assert.equal(requested.searchParams.get('prompt'), 'login');
  const staffLogin = cookie(started, '__Host-spitzli-operator-login=');
  assert.equal((await callback(operator, staff.origin, '/api/auth/callback', 'unexpected-state', staffLogin)).status, 400);
  const signedIn = await callback(operator, staff.origin, '/api/auth/callback', requested.searchParams.get('state'), staffLogin);
  assert.equal(signedIn.headers.get('location'), '/docs');
  const session = cookie(signedIn, '__Host-spitzli-operator-session=');
  const staffPage = (path: string) => operator(new Request(staff.origin + path, { headers: { cookie: session } }));
  const docs = await staffPage('/docs');
  assert.equal(docs.status, 200);
  assert.match(docs.headers.get('cache-control') ?? '', /private, no-store/);
  assert.match(await docs.text(), /src="\/docs\/scalar\.js"/);
  const spec = await staffPage('/docs/openapi.json');
  assert.equal(spec.status, 200);
  assert.equal(spec.headers.get('vary'), 'Cookie');
  assert.match(spec.headers.get('cache-control') ?? '', /private, no-store/);
  const privateSpec = await spec.text();
  assert.deepEqual(Object.keys(asRecord(asRecord(JSON.parse(privateSpec)).paths)), [
    '/v1/operator/offerings', '/v1/operator/offerings/{offering}', '/v1/operator/offerings/{offering}/revisions',
    '/v1/operator/config', '/v1/operator/identity', '/v1/operator/identity/{scope}/{group}', '/v1/operator/plugin/{instance}',
    '/v1/operator/plugins/{namespace}/{instance}', '/v1/operator/plugins', '/v1/operator/customer-invitations',
    '/v1/operator/customer-invitations/{id}/retry', '/v1/operator/customer-invitations/{id}/reconcile', '/v1/operator/customer-invitations/{id}',
    '/v1/operator/me', '/v1/operator/iam', '/v1/operator/iam/accept',
    '/v1/operator/automation/instances', '/v1/operator/automation/offerings', '/v1/operator/automation/billing',
  ]);
  assert(!privateSpec.includes(ctx.operatorToken) && !privateSpec.includes(ctx.operatorOrigin));
  const view = await operator(new Request(staff.origin + '/setup', { headers: { cookie: session } }));
  assert.equal(view.status, 200);
  const html = await view.text();
  assert(html.includes('Datenbank') && html.includes('customer_files'));
  assert(!html.includes(ctx.operatorToken));
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  const revision = /name="revision" value="([^"]+)"/.exec(html)?.[1];
  assert(csrf && revision === '3');
  const submit = (origin: string, expected: string, proof = csrf) => operator(new Request(staff.origin + '/setup', {
    method: 'POST', headers: { origin, cookie: session },
    body: new URLSearchParams({ action: 'workers', csrf: proof, revision: expected, lanes: '5' }),
  }));
  assert.equal((await submit('https://outside.fixture.test', revision)).status, 403);
  assert.equal((await submit(staff.origin, revision, 'wrong-proof')).status, 403);
  assert.equal((await submit(staff.origin, '1')).status, 412);
  assert.equal((await submit(staff.origin, revision)).status, 303);
  assert.equal((await submit(staff.origin, revision)).status, 412);
  const updated = await operator(new Request(staff.origin + '/setup', { headers: { cookie: session } }));
  const currentRevision = /name="revision" value="([^"]+)"/.exec(await updated.text())?.[1];
  assert.equal(currentRevision, '4');
  const placement = await operator(new Request(staff.origin + '/setup', {
    method: 'POST', headers: { origin: staff.origin, cookie: session },
    body: new URLSearchParams({ action: 'placement', csrf, revision: currentRevision, purpose: 'customer_files', backend: 'box' }),
  }));
  assert.equal(placement.status, 303);
  const setup = await (await staffPage('/setup')).text();
  assert(setup.includes('href="/plugins/default">Project status</a>'));
  const pluginPage = await staffPage('/plugins/default');
  assert.equal(pluginPage.status, 200);
  const pluginHtml = await pluginPage.text();
  assert(pluginHtml.includes('name="field.statusLabel"') && pluginHtml.includes('value="configured"'));
  assert(!pluginHtml.includes(ctx.operatorToken));
  const pluginRevision = /name="revision" value="([^"]+)"/.exec(pluginHtml)?.[1];
  assert.equal(pluginRevision, '1');
  const savePlugin = (origin: string, expected: string, label: string, proof = csrf) => operator(new Request(staff.origin + '/plugins/default', {
    method: 'POST', headers: { origin, cookie: session },
    body: new URLSearchParams({ csrf: proof, revision: expected, 'field.statusLabel': label }),
  }));
  assert.equal((await savePlugin('https://outside.fixture.test', '1', 'outside')).status, 403);
  assert.equal((await savePlugin(staff.origin, '1', 'forged', 'wrong-proof')).status, 403);
  assert.equal((await savePlugin(staff.origin, '0', 'stale')).status, 412);
  assert.equal((await savePlugin(staff.origin, '1', 'x'.repeat(1025))).status, 400);
  const savedPlugin = await savePlugin(staff.origin, '1', 'operator-panel');
  assert.equal(savedPlugin.status, 303);
  assert.equal(savedPlugin.headers.get('location'), '/plugins/default');
  assert.equal((await savePlugin(staff.origin, '1', 'lost-update')).status, 412);
  assert.match(await (await staffPage('/plugins/default')).text(), /value="operator-panel"/);
  assert.equal((await staffPage('/plugins/missing')).status, 404);
  assert.equal((await staffPage('/plugins/Invalid')).status, 404);
  assert.equal((await operator(new Request(staff.origin + '/plugins/default'))).status, 303);

  const console = { ...base, origin: 'https://console.fixture.test', coreOrigin: ctx.core,
    clientId: 'fixture-product-client', scopes: 'openid',
    accounts: { clientId: ctx.accountClient, scopes: `openid email audience:${ctx.accountAudience}`,
      registrationOrganization: ctx.registrationOrganization } };
  const accountFlow = mockOAuth(console, ctx.accountClient, '/api/account/callback', ctx.customer);
  const customer = createConsole(console, accountFlow.fetcher);
  const publicDocs = await customer(new Request(console.origin + '/docs'));
  assert.equal(publicDocs.status, 308);
  assert.equal(publicDocs.headers.get('location'), 'https://docs.spitzli.cloud/api-reference');
  const publicSpec = await customer(new Request(console.origin + '/docs/openapi.json'));
  assert.equal(publicSpec.status, 308);
  assert.equal(publicSpec.headers.get('location'), 'https://raw.githubusercontent.com/spitzli/docs/main/openapi/core.json');
  async function accountLogin(token: string, register: boolean) {
    accountFlow.token(token);
    const kickoff = await customer(new Request(console.origin + (register ? '/register?organization=ignored' : '/account/sign-in?organization=ignored')));
    const request = accountFlow.seenAuthorize(kickoff.headers.get('location'));
    assert.equal(request.searchParams.get('prompt'), register ? 'create' : null);
    assert.equal(request.searchParams.get('scope'), register
      ? `${console.accounts.scopes} urn:zitadel:iam:org:id:${ctx.registrationOrganization}`
      : console.accounts.scopes);
    const login = cookie(kickoff, '__Host-spitzli-account-login=');
    return callback(customer, console.origin, '/api/account/callback', request.searchParams.get('state'), login);
  }
  for (const token of [ctx.unverified, ctx.otherOrganization, ctx.staffAccountToken]) {
    const denied = await accountLogin(token, true);
    assert.equal(denied.status, 403);
    assert(!denied.headers.getSetCookie().some(value => value.startsWith('__Host-spitzli-account-session=')));
  }
  const completed = await accountLogin(ctx.customer, true);
  assert.equal(completed.headers.get('location'), '/account');
  const accountCookie = cookie(completed, '__Host-spitzli-account-session=');
  const account = await customer(new Request(console.origin + '/account', { headers: { cookie: accountCookie } }));
  assert.equal(account.status, 200);
  const overview = await account.text();
  assert(overview.includes('Persönlicher Workspace'));
  assert(!overview.includes(ctx.customer));
  assert.equal((await operator(new Request(staff.origin + '/setup', { headers: { cookie: accountCookie } }))).status, 303);
  assert.equal((await operator(new Request(staff.origin + '/plugins/default', { headers: { cookie: accountCookie } }))).status, 303);
  assert.equal((await operator(new Request(staff.origin + '/docs/openapi.json', { headers: { cookie: accountCookie } }))).status, 401);
  assert.equal((await accountLogin(ctx.customer, true)).headers.get('location'), '/account');
  assert.equal((await accountLogin(ctx.customer, false)).headers.get('location'), '/account');
  const staffAtConsole = await accountLogin(ctx.staffAccountToken, false);
  assert.equal(staffAtConsole.headers.get('location'), '/account');
  const staffCustomerCookie = cookie(staffAtConsole, '__Host-spitzli-account-session=');
  const staffCustomer = await customer(new Request(console.origin + '/account', { headers: { cookie: staffCustomerCookie } }));
  assert.equal(staffCustomer.status, 200);
  assert.match(await staffCustomer.text(), /Persönlicher Workspace/);
  assert.equal((await operator(new Request(staff.origin + '/docs/openapi.json', { headers: { cookie: staffCustomerCookie } }))).status, 401);
  return staffPage;
}

type ToolsContext = {
  issuer: string;
  core: string;
  project: string;
  neighbor: string;
  member: string;
  outsider: string;
  grant(this: void, enabled: boolean): void;
};

export async function testProjectTools(ctx: ToolsContext) {
  const console = { issuer: ctx.issuer, key: randomBytes(32), bind: '127.0.0.1', port: 3000,
    origin: 'https://console.fixture.test', coreOrigin: ctx.core, clientId: 'fixture-product-client', scopes: 'openid' };
  const flow = mockOAuth(console, console.clientId, '/api/auth/callback', ctx.member);
  const customer = createConsole(console, flow.fetcher);
  const tools = `/projects/${ctx.project}/tools`;
  const tool = `${tools}/example.projectstatus.v1`;
  async function signIn(token: string, next: string) {
    flow.token(token);
    const anonymous = await customer(new Request(console.origin + next));
    assert.equal(anonymous.status, 303);
    const kickoff = await customer(new Request(console.origin + (anonymous.headers.get('location') ?? '')));
    const request = flow.seenAuthorize(kickoff.headers.get('location'));
    const signedIn = await callback(customer, console.origin, '/api/auth/callback', request.searchParams.get('state'), cookie(kickoff, '__Host-spitzli-login='));
    assert.equal(signedIn.headers.get('location'), next);
    const session = cookie(signedIn, '__Host-spitzli-session=');
    return (path: string, method = 'GET', origin = console.origin) =>
      customer(new Request(console.origin + path, { method, headers: { cookie: session, ...(method === 'POST' ? { origin } : {}) } }));
  }
  const member = await signIn(ctx.member, tools);
  const listing = await member(tools);
  assert.equal(listing.status, 200);
  assert.match(await listing.text(), /href="\/projects\/[0-9]+\/tools\/example\.projectstatus\.v1">Project status<\/a>/);
  const page = await (await member(tool)).text();
  assert.match(page, /<button type="submit">Abfragen<\/button>/);
  const release = /action="[^"]+\?release=([a-f0-9]{64})"/.exec(page)?.[1];
  assert(release);
  const pinned = `${tool}?release=${release}`;
  assert.equal((await member(pinned, 'POST', 'https://outside.fixture.test')).status, 403);
  assert.equal((await member(tool, 'POST')).status, 400);
  assert.equal((await member(`${pinned}&release=${release}`, 'POST')).status, 400);
  assert.equal((await member(`${tool}?release=${'0'.repeat(64)}`, 'POST')).status, 409);
  const invoked = await member(pinned, 'POST');
  assert.equal(invoked.status, 200);
  assert.match(invoked.headers.get('x-request-id') ?? '', /^[a-f0-9]{32}$/);
  assert.match(await invoked.text(), /<dt>Status<\/dt><dd data-tool-value>operator-panel<\/dd>/);
  assert.match(await (await member(`/projects/${ctx.neighbor}/tools`)).text(), /keine Tools/);
  assert.equal((await member(`/projects/${ctx.neighbor}/tools/example.projectstatus.v1`)).status, 404);
  assert.equal((await member(`/projects/${ctx.neighbor}/tools/example.projectstatus.v1`, 'POST')).status, 404);
  assert.equal((await member(`${tools}/example.unknown.v1`)).status, 404);
  const outsider = await signIn(ctx.outsider, tools);
  assert.match(await (await outsider(tools)).text(), /keine Tools/);
  assert.equal((await outsider(pinned, 'POST')).status, 404);
  ctx.grant(false);
  assert.match(await (await member(tools)).text(), /keine Tools/);
  assert.equal((await member(pinned, 'POST')).status, 404);
  ctx.grant(true);
  assert.equal((await member(pinned, 'POST')).status, 200);
}
