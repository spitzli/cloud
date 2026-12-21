import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { asRecord } from '../tests/client';
import { accountAudience, accountClient, apiAudience, type startIssuer } from '../tests/issuer';
import { testOnboarding, testProjectTools } from './onboarding-evidence';
import { testIdentityOrganizations } from './identity-organization-evidence';
import { pluginBrowserEvidence, pluginMicrofrontendEvidence } from './plugin-ui-browser';

type Settings = Record<string, string>;
type Context = {
  dir: string;
  server: string;
  project: string;
  neighbor: string;
  userToken: string;
  adminDsn: string;
  base: Settings;
  issuer: ReturnType<typeof startIssuer>;
  run(this: void, command: string[], settings?: Settings): string;
  launch(this: void, command: string[], settings: Settings): Promise<unknown>;
  port(this: void): Promise<number>;
  until(this: void, label: string, predicate: () => boolean | Promise<boolean>): Promise<void>;
};

export async function testInstallationConfig(ctx: Context) {
  const { dir, server, base, run, launch, port, until, adminDsn, issuer } = ctx;
  const sql = (statement: string) => run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', statement]);
  const [operatorPort, providerPort, corePort] = await Promise.all([port(), port(), port()]);
  const operatorOrigin = `http://127.0.0.1:${operatorPort}`;
  const operatorToken = randomBytes(32).toString('hex');
  const staffAudience = 'sandbox-staff', staffClient = 'sandbox-staff-client';
  const staffSubject = 'staff-fixture';
  const organization = '1000001';
  const staffOrganization = '1000002';
  const homeClaim = 'urn:zitadel:iam:user:resourceowner:id';
  const staffToken = issuer.userInfoToken(staffSubject, staffAudience, { azp: staffClient }, {
    email_verified: true, [homeClaim]: staffOrganization,
  });
  const staffIdentity = { issuer: issuer.origin, audience: staffAudience, client_id: staffClient, subjects: [staffSubject],
    userinfo_url: `${issuer.origin}/userinfo`, required_userinfo_claim: { name: homeClaim, value: staffOrganization } };
  const accounts = { audience: accountAudience, client_id: accountClient, userinfo_url: `${issuer.origin}/userinfo`,
    required_userinfo_claim: { name: homeClaim, value: organization }, self_service_registration: true };
  const providerToken = randomBytes(32).toString('hex');
  const operatorKey = resolve(dir, 'config-operator.token');
  const providerKey = resolve(dir, 'config-example-provider.token');
  const identityKey = resolve(dir, 'config-zitadel.token');
  const identityToken = randomBytes(32).toString('hex');
  writeFileSync(operatorKey, operatorToken, { mode: 0o600 });
  writeFileSync(providerKey, providerToken, { mode: 0o600 });
  writeFileSync(identityKey, identityToken, { mode: 0o600 });
  let identityRevision = 1;
  let cloudPolicy: Record<string, unknown> | undefined;
  const identityProvider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (request.headers.get('authorization') !== `Bearer ${identityToken}`) return new Response(null, { status: 401 });
    const path = new URL(request.url).pathname;
    if (path === '/.well-known/openid-configuration') return Response.json({ ui_locales_supported: ['de', 'en'] });
    if (path === '/v2/organizations/_search') return Response.json({ result: [
      { id: organization, name: 'Cloud' }, { id: staffOrganization, name: 'Admin' },
    ] });
    if (path === '/admin/v1/policies/login' || (path === '/management/v1/policies/login'
      && request.headers.get('x-zitadel-orgid') === organization)) {
      if (request.method === 'POST' && !cloudPolicy) {
        cloudPolicy = asRecord(await request.json());
        identityRevision++;
        return Response.json({});
      }
      if (request.method === 'DELETE' && cloudPolicy) {
        cloudPolicy = undefined;
        identityRevision++;
        return Response.json({});
      }
      if (request.method === 'GET') return Response.json({ policy: {
        allowUsernamePassword: true, isDefault: !cloudPolicy, secondFactors: ['SECOND_FACTOR_TYPE_OTP'],
        providerOnlyField: identityToken, details: { sequence: String(identityRevision) }, ...cloudPolicy,
      } });
    }
    return new Response(null, { status: 404 });
  } });
  const configDsn = new URL(adminDsn);
  configDsn.username = 'sandbox_config';
  configDsn.password = randomBytes(24).toString('hex');
  sql(`CREATE ROLE sandbox_config LOGIN PASSWORD '${configDsn.password}';
       GRANT USAGE ON SCHEMA public TO sandbox_config;
       GRANT SELECT ON cloud_schema,installation_config TO sandbox_config;
       GRANT EXECUTE ON FUNCTION save_installation_config(bigint,jsonb,jsonb,text,text,text[]),
         expire_customer_invitations(text),bound_file_destinations(),read_extension_configuration(text,text,text),
         save_extension_configuration(text,text,text,bigint,jsonb,text),
         begin_identity_settings_change(text,text,text,text,text,text,text,jsonb),
         finish_identity_settings_change(text,text,text),
         read_identity_organization_binding(bigint),
         begin_scoped_identity_organization_binding(bigint,bigint,text,text,text,text,text,text,text,text,text[],boolean),
         finish_identity_organization_binding(bigint,text,text,text,text),
         detach_identity_organization_binding(bigint,bigint,text,text,text,text,text),
         operator_archive_onboarded_organization(bigint,text,text,text,text,text,text),
         read_operator_iam(),operator_revoke_unlisted_viewer_grants(text,text[],text) TO sandbox_config`);
  const workspaceA = sql(`SELECT organization FROM projects WHERE id=${ctx.project}`);
  const workspaceB = sql(`SELECT organization FROM projects WHERE id=${ctx.neighbor}`);
  const file = resolve(dir, 'configuration-seed.yml');
  const extension = {
    manifest: resolve('examples/m5-project-status/manifest.yml'),
    descriptors: resolve('target/m5-project-status.bin'),
    provider_endpoint: `http://127.0.0.1:${providerPort}`,
    provider_token_file: providerKey,
  };
  const backends = {
    box: { backend: 'sftp', endpoint: 'box.example.test:23', credentials: { 'area-a': { user: 'area_a', key_file: 'area-a-key' } } },
    objects: { backend: 's3', endpoint: 'https://objects.example.test', bucket: 'fixture-files', region: 'us-east-1', credentials: {
      'area-b': { access_key_file: 'area-b-access', secret_key_file: 'area-b-secret' },
      'area-next': { access_key_file: 'area-next-access', secret_key_file: 'area-next-secret' },
    } },
  };
  const fileStorage = (fallback: string) => ({
    backends, placement: { customer_files: { default: fallback, workspaces: { [workspaceB]: 'objects' } } },
  });
  const write = (concurrency: number, fallback: string) =>
    writeFileSync(file, JSON.stringify({ extension, operator_identity: staffIdentity, accounts, worker_concurrency: concurrency,
      identity_management: { provider: 'zitadel', origin: identityProvider.url.origin,
        token_file: identityKey, subjects: [staffSubject], organization_ids: [organization], allow_instance_settings: true },
      file_storage: fileStorage(fallback) }), { mode: 0o600 });
  write(1, 'box');
  run([server, '--config', file, 'extension', 'install'], { ...base, CLOUD_ADMIN_DSN: adminDsn });
  run([server, '--config', file, 'extension', 'enable-provider'], { ...base, CLOUD_ADMIN_DSN: adminDsn });
  run([server, '--config', file, 'extension', 'grant', ctx.project, 'developer-a'], { ...base, CLOUD_ADMIN_DSN: adminDsn });
  await launch([resolve('target/debug/m5-project-status-provider')], {
    PROVIDER_LISTEN: `127.0.0.1:${providerPort}`, PROVIDER_TOKEN: providerToken,
  });
  await launch([server, '--config', file, 'config-serve'], {
    CLOUD_CONFIG_DSN: configDsn.href, CLOUD_CONFIG_LISTEN: `127.0.0.1:${operatorPort}`,
    CLOUD_CONFIG_STORAGE_HOSTS: 'box.example.test,objects.example.test',
  });
  const configPath = '/v1/operator/config';
  const pluginPath = '/v1/operator/plugin/default';
  const operator = (path: string, value?: object, revision?: string) =>
    fetch(operatorOrigin + path, { method: value ? 'PUT' : 'GET', headers: {
      authorization: `Bearer ${staffToken}`,
      ...(value ? { 'content-type': 'application/json' } : {}),
      ...(revision ? { 'if-match': revision } : {}),
    }, body: value && JSON.stringify(value) });
  const snapshot = async () => asRecord(await (await operator(configPath)).json());
  const asStaff = (token: string, path = configPath, value?: object, revision?: string) =>
    fetch(operatorOrigin + path, { method: value ? 'PUT' : 'GET', headers: {
      authorization: `Bearer ${token}`,
      ...(value ? { 'content-type': 'application/json' } : {}),
      ...(revision ? { 'if-match': revision } : {}),
    }, body: value && JSON.stringify(value) });
  await until('first configuration import', async () => (await snapshot()).revision === 1);
  assert.equal((await fetch(operatorOrigin + configPath)).status, 401);
  for (const denied of [
    { token: ctx.userToken, status: 401 },
    { token: operatorToken, status: 401 },
    { token: issuer.userInfoToken(staffSubject,[staffAudience,apiAudience],{ azp: staffClient },{ email_verified:true }), status:401 },
    { token: issuer.userInfoToken(staffSubject,staffAudience,{ azp: accountClient },{ email_verified:true }), status:401 },
    { token: issuer.userInfoToken(staffSubject,staffAudience,{ azp:staffClient,act:{sub:'fixture'} },{ email_verified:true }), status:401 },
    { token: issuer.userInfoToken('unlisted-staff',staffAudience,{ azp: staffClient },{ email_verified:true }), status:403 },
    { token: issuer.userInfoToken(staffSubject,staffAudience,{ azp: staffClient },{ email_verified:true,[homeClaim]:organization }), status:403 },
    { token: issuer.userInfoToken(staffSubject,staffAudience,{ azp:staffClient },{ email_verified:true,[homeClaim]:'1000002',sub:'other' }), status:403 },
  ]) assert.equal((await asStaff(denied.token)).status,denied.status);
  assert.equal((await asStaff(staffToken)).status,200);
  const identityPath = '/v1/operator/identity';
  const loginPolicyPath = `${identityPath}/${organization}/login`;
  assert.equal((await fetch(operatorOrigin + identityPath)).status, 401);
  assert.equal((await asStaff(operatorToken, identityPath)).status, 401);
  assert.equal((await asStaff(staffToken, `${identityPath}/${staffOrganization}/login`)).status, 404);
  const identityCatalog = asRecord(await (await operator(identityPath)).json());
  assert.deepEqual(identityCatalog.organizations, [{ id: organization, name: 'Cloud' }]);
  const loginPolicy = await operator(loginPolicyPath);
  const loginRevision = loginPolicy.headers.get('etag');
  assert.match(loginRevision ?? '', /^"[a-f0-9]{64}"$/);
  const policyBody = asRecord(await loginPolicy.json());
  assert.equal(policyBody.inherited,true);
  assert(!JSON.stringify(policyBody).includes(identityToken));
  assert.equal((await operator(loginPolicyPath,{ forceMfa: true })).status,428);
  assert.equal((await operator(loginPolicyPath,{ serviceToken: 'invalid' }, loginRevision ?? '')).status,400);
  assert.equal((await operator(loginPolicyPath,{ defaultRedirectUri: 'https://external.fixture.test' }, loginRevision ?? '')).status,400);
  const changedIdentity = await operator(loginPolicyPath,{ forceMfa: true },loginRevision ?? '');
  assert.equal(changedIdentity.status,200);
  assert.deepEqual(cloudPolicy?.secondFactors,['SECOND_FACTOR_TYPE_OTP']);
  assert.equal((await operator(loginPolicyPath,{ forceMfa: false },loginRevision ?? '')).status,412);
  const reset = await fetch(operatorOrigin + loginPolicyPath, { method: 'DELETE', headers: {
    authorization: `Bearer ${staffToken}`, 'if-match': changedIdentity.headers.get('etag') ?? '',
  } });
  assert.equal(reset.status,200);
  assert.equal(asRecord(await reset.json()).inherited,true);
  assert.equal(sql(`SELECT count(*) FROM identity_settings_audit WHERE outcome='applied' AND staff_subject='${staffSubject}'`),'2');
  const initial = await operator(configPath);
  assert.equal(initial.headers.get('etag'), '"1"');
  const initialSettings = asRecord(asRecord(await initial.json()).settings);
  assert.equal((await operator(configPath, { ...initialSettings, worker_concurrency: 2 })).status, 428);
  assert.equal((await operator(configPath, { ...initialSettings, worker_concurrency: 2 }, '"1"')).status, 200);
  assert.equal((await operator(configPath, { ...initialSettings, worker_concurrency: 4 }, '"1"')).status, 412);
  const workerDsn = base.CLOUD_WORKER_DSN;
  assert(workerDsn);
  assert.equal(run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', workerDsn,
    '-c', 'SELECT public.installation_worker_concurrency()']), '2');
  const importedAgain = asRecord(JSON.parse(run([server, '--config', file, 'config-import'], {
    CLOUD_CONFIG_DSN: configDsn.href,
    CLOUD_CONFIG_STORAGE_HOSTS: 'box.example.test,objects.example.test',
  })));
  assert.equal(importedAgain.revision, 2);

  const register = (workspace: string, name: string, reference: string, root = '/managed-files') => asRecord(JSON.parse(run(
    [server, 'register-file-area-for', workspace, name, 'customer_files', root, reference, '1048576'],
    { CLOUD_ADMIN_DSN: adminDsn },
  )));
  const area = register(workspaceA, 'Team files', 'area-a');
  assert.equal(area.backend, 'sftp');
  assert.equal(area.purpose, 'customer_files');
  assert.equal(register(workspaceB, 'Object files', 'area-b').backend, 's3');
  write(1, 'objects');
  await until('file edit merges with API change', async () => (await snapshot()).revision === 3);
  const merged = asRecord((await snapshot()).settings);
  assert.equal(merged.worker_concurrency, 2);
  assert.equal(asRecord(asRecord(asRecord(merged.file_storage).placement).customer_files).default, 'objects');
  assert.equal(register(workspaceA, 'Team files', 'area-a').id, area.id);
  assert.equal(register(workspaceA, 'New files', 'area-next', '/new-files').backend, 's3');
  const changed = { ...fileStorage('objects'), backends: { ...backends, box: { ...backends.box, endpoint: 'objects.example.test:23' } } };
  assert.equal((await operator(configPath, { ...merged, file_storage: changed }, '"3"')).status, 409);
  assert.equal((await operator(configPath, { ...merged, file_storage: {
    ...changed, backends: { ...changed.backends, untrusted: { ...backends.box, endpoint: 'untrusted.example.test:23' } },
  } }, '"3"')).status, 400);
  write(3, 'box');
  // The permanent API write must survive an import which also contains conflicting file edits.
  await Bun.sleep(2400);
  const retained = await snapshot();
  assert.equal(retained.revision, 3);
  assert.equal(asRecord(retained.settings).worker_concurrency, 2);
  assert.equal(sql('SELECT count(*) FROM installation_config_audit'), '3');

  const loginPort = await port();
  const loginTokenFile = resolve(dir, 'identity-login-grpc.token');
  const loginConfig = resolve(dir, 'identity-login-grpc.yml');
  writeFileSync(loginTokenFile, randomBytes(32).toString('hex'), { mode: 0o600 });
  writeFileSync(loginConfig, JSON.stringify({
    listen: `127.0.0.1:${loginPort}`, issuer: issuer.origin, token_file: loginTokenFile,
  }), { mode: 0o600 });
  await launch([resolve('target/debug/zitadel-identity-provider'), '--config', loginConfig], {});
  await until('login-only identity provider', async () => {
    const connection = await Bun.connect({
      hostname: '127.0.0.1', port: loginPort, socket: { data() {} },
    }).catch(() => undefined);
    connection?.end();
    return connection !== undefined;
  });
  const baseManifest = resolve('.plugin-sources/zitadel/plugin.yml');
  const loginManifest = resolve(dir, 'identity-login-manifest.yml');
  writeFileSync(loginManifest, `${await Bun.file(baseManifest).text()}requires:
  - installation: issuer
    kind: identity
    version: ^0.1
    capability: oidc
`);
  const loginInstallation = {
    endpoint: `http://127.0.0.1:${loginPort}`, issuer: issuer.origin, token_file: loginTokenFile,
  };
  const apiFile = resolve(dir, 'plugin-login-core.yml');
  writeFileSync(apiFile, JSON.stringify({
    ...asRecord(await Bun.file(file).json()),
    identity_plugins: {
      'bootstrap-issuer': { ...loginInstallation, manifest: baseManifest },
      'customer-login': { ...loginInstallation, manifest: loginManifest, dependencies: { issuer: 'bootstrap-issuer' } },
    },
    identity_provider: { login: 'customer-login' },
  }), { mode: 0o600 });
  const apiEnvironment = { ...base };
  delete apiEnvironment.CLOUD_ISSUER;
  await launch([server, '--config', apiFile, 'api'], {
    ...apiEnvironment, CLOUD_HTTP_LISTEN: `127.0.0.1:${corePort}`, CLOUD_GRPC_DISABLED: '1',
  });
  const core = `http://127.0.0.1:${corePort}`;
  await until('plugin API', async () => (await fetch(core + '/healthz')).ok);
  const mixed = issuer.token('developer-a',[apiAudience,staffAudience]);
  assert.equal((await fetch(`${core}/v1/projects/${ctx.project}/apps`,{headers:{authorization:`Bearer ${mixed}`}})).status,401);
  assert.equal((await fetch(`${core}/v1/account/register`,{method:'POST',headers:{authorization:`Bearer ${staffToken}`}})).status,401);
  const plugin = await operator(pluginPath);
  assert.equal(plugin.status, 200);
  const described = asRecord(asRecord(await plugin.json()).contract);
  assert(Array.isArray(described.ui) && described.ui.length === 2);
  assert(asRecord(described.configuration).message === 'example.projectstatus.v1.ProjectStatusConfiguration');
  const scopedPath = '/v1/operator/plugins/example.projectstatus.v1/default';
  const scoped = await asStaff(staffToken, scopedPath);
  assert.equal(scoped.status, 200);
  assert.match(scoped.headers.get('etag') ?? '', /^"[a-f0-9]{64}:default:0"$/);
  const catalog = await asStaff(staffToken, '/v1/operator/plugins');
  assert.equal(catalog.status, 200);
  assert.equal((asRecord(await catalog.json()).items as unknown[]).length, 1);
  assert.equal((await asStaff(staffToken, '/v1/operator/plugins/example.unknown.v1/default')).status, 404);
  assert.equal((await asStaff(staffToken, scopedPath, { statusLabel: 'invalid' }, '"0"')).status, 412);
  assert.equal((await operator(pluginPath, { unexpected: 'invalid' }, '"0"')).status, 400);
  assert.equal((await asStaff(staffToken,pluginPath, { statusLabel: 'configured' }, '"0"')).status, 200);
  assert.equal((await operator(pluginPath, { statusLabel: 'stale' }, '"0"')).status, 412);
  const extensionPath = `/v1/projects/${ctx.project}/extensions/example.projectstatus.v1/status`;
  await until('configured plugin receives typed settings', async () =>
    asRecord(await (await fetch(core + extensionPath, { headers: { authorization: `Bearer ${ctx.userToken}` } })).json()).status === 'configured');
  assert.equal(sql('SELECT count(*) FROM extension_configuration_audit'), '1');
  const staffEmail = 'staff-fixture@example.invalid';
  const accountToken = (subject: string, org: string, verified: boolean, email?: string) =>
    issuer.userInfoToken(subject, accountAudience, { azp: accountClient }, { email_verified: verified, [homeClaim]: org, email });
  const customerToken = accountToken('registered-fixture', organization, true);
  const staffAccountToken = accountToken(staffSubject, staffOrganization, true, staffEmail);
  const productToken = issuer.token(staffSubject, apiAudience);
  assert.equal((await asStaff(staffAccountToken)).status, 401);
  assert.equal((await asStaff(productToken)).status, 401);
  const accountApi = (token: string, path: string, method = 'GET', body?: object) =>
    fetch(core + path, { method, headers: { authorization: `Bearer ${token}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    }, body: body && JSON.stringify(body) });
  const ensure = (token: string) => accountApi(token, '/v1/account/personal-workspace', 'POST');
  for (const denied of [
    accountToken('unlisted-staff', staffOrganization, true, staffEmail),
    accountToken(staffSubject, staffOrganization, false),
    accountToken(staffSubject, '1000003', true),
  ]) assert.equal((await ensure(denied)).status, 403);
  assert.equal((await ensure(staffToken)).status, 401);
  const staffPage = await testOnboarding({
    issuer:issuer.origin, core, operatorOrigin, operatorClient:staffClient, operatorAudience:staffAudience, operatorToken:staffToken, staffAccountToken,
    accountClient, accountAudience, registrationOrganization:organization,
    customer:customerToken,
    unverified:accountToken('unverified-fixture',organization,false),
    otherOrganization:accountToken('wrong-org-fixture','1000003',true),
  });
  const identityPage = await staffPage('/identity?scope=' + organization);
  assert.equal(identityPage.status,200);
  assert.match(await identityPage.text(), /MFA verlangen/);
  const provisionedStaff = await ensure(staffAccountToken);
  assert.equal(provisionedStaff.status, 200);
  const { project: staffProject, workspace: staffWorkspace } = asRecord(await provisionedStaff.json());
  const { project: customerProject, workspace: customerWorkspace } = asRecord(await (await ensure(customerToken)).json());
  assert(typeof staffProject === 'string' && typeof staffWorkspace === 'string');
  assert(typeof customerProject === 'string' && typeof customerWorkspace === 'string');
  assert.notEqual(staffWorkspace, customerWorkspace);
  const apps = (project: string) => accountApi(productToken, `/v1/projects/${project}/apps`);
  assert.equal((await apps(staffProject)).status, 200);
  assert.equal((await apps(customerProject)).status, 403);
  const invite = await accountApi(customerToken, `/v1/account/workspaces/${customerWorkspace}/invitations`, 'POST', { email: staffEmail, role: 'viewer' });
  assert.equal(invite.status, 201);
  const { token } = asRecord(await invite.json());
  assert(typeof token === 'string');
  assert.equal((await accountApi(staffAccountToken, '/v1/account/workspace-invitations/accept', 'POST', { token })).status, 200);
  assert.equal((await apps(customerProject)).status, 200);
  assert.equal((await apps(ctx.neighbor)).status, 403);
  assert.equal(sql(`SELECT count(*) FROM identities i JOIN personal_workspaces w ON w.principal=i.principal WHERE i.subject='${staffSubject}'`), '1');
  assert.equal(sql("SELECT count(*) FROM identities i JOIN personal_workspaces w ON w.principal=i.principal WHERE i.subject='registered-fixture'"),'1');
  assert.equal(sql("SELECT count(*) FROM identities WHERE subject IN ('unverified-fixture','wrong-org-fixture','unlisted-staff')"),'0');
  assert.equal(sql(`SELECT count(*) FROM installation_config_audit WHERE revision IN (4,5) AND staff_issuer='${issuer.origin}' AND staff_subject='${staffSubject}'`), '2');
  const saved = asRecord(asRecord(await (await asStaff(staffToken)).json()).settings);
  const placement = asRecord(asRecord(asRecord(saved.file_storage).placement).customer_files);
  assert.equal(saved.worker_concurrency, 5);
  assert.equal(placement.default, 'box');
  assert.equal(asRecord(placement.workspaces)[workspaceB], 'objects');
  assert.equal(sql(`SELECT count(*) FROM extension_configuration_audit WHERE staff_issuer='${issuer.origin}' AND staff_subject='${staffSubject}'`),'2');
  const outsider = issuer.token('developer-b', apiAudience);
  const extensionGrant = (enabled: boolean) => run([server, '--config', file, 'extension', enabled ? 'grant' : 'revoke', ctx.project, 'developer-a'],
    { ...base, CLOUD_ADMIN_DSN: adminDsn });
  const toolsOf = async (project: string, token: string) => asRecord(await (await fetch(`${core}/v1/projects/${project}/extensions`,
    { headers: { authorization: `Bearer ${token}` } })).json()).items;
  const manifestSha256 = createHash('sha256').update(await Bun.file('examples/m5-project-status/manifest.yml').bytes()).digest('hex');
  assert.deepEqual(await toolsOf(ctx.project, ctx.userToken), [{
    namespace: 'example.projectstatus.v1', title: 'Project status', path: extensionPath,
    release: { manifestSha256, version: '0.1.1' },
    view: { version: 1, actionLabel: 'Abfragen', fields: [{ field: 'status', label: 'Status' }] },
  }]);
  assert.deepEqual(await toolsOf(ctx.neighbor, ctx.userToken), []);
  assert.deepEqual(await toolsOf(ctx.project, outsider), []);
  assert.equal((await fetch(`${core}/v1/projects/${ctx.project}/extensions`)).status, 401);
  assert.equal((await fetch(`${core}/v1/projects/${ctx.neighbor}/extensions/example.projectstatus.v1/status`,
    { headers: { authorization: `Bearer ${ctx.userToken}` } })).status, 403);
  await testProjectTools({ issuer: issuer.origin, core, project: ctx.project, neighbor: ctx.neighbor,
    member: ctx.userToken, outsider, grant: extensionGrant });
  await pluginBrowserEvidence({ issuer: issuer.origin, core, operatorOrigin, project: ctx.project, neighbor: ctx.neighbor,
    staff: staffToken, staffClient, staffAudience, member: ctx.userToken, outsider, product: productToken,
    identityOrganization: organization, grant: extensionGrant });
  assert.equal(sql(`SELECT count(*) FROM extension_configuration_audit WHERE staff_issuer='${issuer.origin}' AND staff_subject='${staffSubject}'`),'3');
  await pluginMicrofrontendEvidence({
    dir, issuer: issuer.origin, core, project: ctx.project, neighbor: ctx.neighbor, member: ctx.userToken, outsider,
    revoke() {
      const roles = sql(`WITH removed AS (DELETE FROM project_roles WHERE project=${ctx.project} RETURNING *)
        SELECT COALESCE(json_agg(removed), '[]'::json) FROM removed`);
      return () => { sql(`INSERT INTO project_roles SELECT * FROM json_populate_recordset(NULL::project_roles, '${roles.replaceAll("'", "''")}')`); };
    },
  });
  const otherStaff = issuer.userInfoToken('other-directory-staff', staffAudience, { azp: staffClient }, {
    email_verified: true, [homeClaim]: staffOrganization,
  });
  await testIdentityOrganizations({ dir, server, database: configDsn.href,
    operatorIdentity: { ...staffIdentity, subjects: [staffSubject, 'other-directory-staff'] },
    staff: staffToken, otherStaff, customer: customerToken, storageHosts: 'box.example.test,objects.example.test',
    sql, launch, port, until });
  issuer.revokeUserInfo(staffToken);
  assert.equal((await asStaff(staffToken)).status,401);
  assert.equal((await staffPage('/docs/openapi.json')).status, 401);
  assert.equal((await staffPage('/docs')).status, 303);
  await identityProvider.stop(true);
  const servicePort = await port();
  await launch([server,'config-serve'], {
    CLOUD_CONFIG_DSN: configDsn.href,
    CLOUD_CONFIG_LISTEN: `127.0.0.1:${servicePort}`,
    CLOUD_CONFIG_TOKEN_FILE: operatorKey,
  });
  await until('separate service credential mode', async () => (await fetch(
    `http://127.0.0.1:${servicePort}${configPath}`, { headers:{authorization:`Bearer ${operatorToken}`} })).status===200);
}
