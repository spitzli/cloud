import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asRecord, image } from './client';

const { TEST_GRPC_TLS, TEST_CA, TEST_PROJECT, TEST_NEIGHBOR, TEST_TOKEN, TEST_OTHER_TOKEN } = process.env;
assert(TEST_GRPC_TLS && TEST_CA && TEST_PROJECT && TEST_NEIGHBOR && TEST_TOKEN && TEST_OTHER_TOKEN);
const endpoint = `https://${TEST_GRPC_TLS}`;
const directory = mkdtempSync(join(tmpdir(), 'spitzli-cli-test-'));
const session = join(directory, 'session.json');
const token = join(directory, 'token');
const other = join(directory, 'other');
writeFileSync(token, TEST_TOKEN, { mode: 0o600 });
writeFileSync(other, TEST_OTHER_TOKEN, { mode: 0o600 });
const spawn = (args: string[], project?: string) => Bun.spawn(['target/debug/spitzli', ...args], {
  env: { ...process.env, SPITZLI_PROJECT: project }, stdout: 'pipe', stderr: 'pipe',
});

async function run(args: string[], code = 0, project?: string) {
  const child = spawn(args, project);
  const [out, error, actual] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  assert.equal(actual, code, error);
  return { out, error };
}

const common = ['--endpoint', endpoint, '--ca-file', TEST_CA, '--output', 'json'];
let challenge: string | null = null;
let redirect = '';
let loginHint = '';
let login: ReturnType<typeof spawn> | undefined;
const issuer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/.well-known/openid-configuration' || url.pathname === '/tenant/.well-known/openid-configuration') {
      return Response.json({ issuer: url.origin, authorization_endpoint: url.origin + '/authorize', token_endpoint: url.origin + '/token', userinfo_endpoint: url.origin + '/userinfo' });
    }
    if (url.pathname === '/authorize') {
      assert.equal(url.searchParams.get('client_id'), 'spitzli-native-test');
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(url.searchParams.get('prompt'), 'select_account');
      loginHint = url.searchParams.get('login_hint') ?? '';
      challenge = url.searchParams.get('code_challenge');
      redirect = url.searchParams.get('redirect_uri') ?? '';
      const state = url.searchParams.get('state');
      assert(state && redirect.startsWith('http://127.0.0.1:') && challenge);
      return Response.redirect(`${redirect}?state=${state}&code=qualification-code`);
    }
    if (url.pathname === '/token') {
      const body = new URLSearchParams(await request.text());
      const verifier = body.get('code_verifier');
      assert(verifier && challenge);
      assert.equal(createHash('sha256').update(verifier).digest('base64url'), challenge);
      assert.equal(body.get('code'), 'qualification-code');
      assert.equal(body.get('redirect_uri'), redirect);
      assert.equal(body.get('resource'), 'urn:spitzli:test:api');
      if (loginHint === 'denied@example.test') return new Response(null, { status: 400 });
      return Response.json({ access_token: loginHint === 'bob@example.test' ? TEST_OTHER_TOKEN : TEST_TOKEN,
        token_type: 'Bearer', expires_in: 600 });
    }
    if (url.pathname === '/userinfo') {
      const credential = request.headers.get('authorization');
      assert(credential === `Bearer ${TEST_TOKEN}` || credential === `Bearer ${TEST_OTHER_TOKEN}`);
      const bob = credential === `Bearer ${TEST_OTHER_TOKEN}`;
      return Response.json({ sub: bob ? 'developer-b' : 'developer-a',
        email: bob ? 'bob@example.test' : 'alice@example.test', email_verified: true });
    }
    return new Response(null, { status: 404 });
  },
});

async function signIn(account: string, outcome: 'page' | 'guide' | 'denied' = 'page') {
  login = spawn([...common, '--session-file', session, 'login', account, '--no-browser',
    '--issuer', issuer.url.origin, '--client-id', 'spitzli-native-test', '--resource', 'urn:spitzli:test:api',
    ...(outcome === 'guide' ? ['--open-guide'] : [])]);
  const reader = login.stderr.getReader();
  let diagnostics = '';
  let authUrl: string | undefined;
  const decoder = new TextDecoder();
  while (!authUrl) {
    const next = await reader.read();
    assert(!next.done, diagnostics);
    diagnostics += decoder.decode(next.value, { stream: true });
    authUrl = diagnostics.match(/\n(http:\/\/[^\n]+)\n/)?.[1];
  }
  const browser = new URL(authUrl);
  const callback = browser.searchParams.get('redirect_uri');
  assert(callback);
  const wrong = await fetch(callback + '?state=wrong&code=qualification-code');
  assert.equal(wrong.status, 400);
  assert.equal(wrong.headers.get('referrer-policy'), 'no-referrer');
  assert(!((await wrong.text()).includes('qualification-code')));
  assert.equal((await fetch(new URL('/complete', callback))).status, 409);

  const begin = await fetch(browser, { redirect: 'manual' });
  const challenge = begin.headers.get('location');
  assert(challenge);
  const completed = await fetch(challenge, { redirect: 'manual' });
  assert.equal(completed.status, 303);
  assert.equal(completed.headers.get('location'), '/complete');
  assert.equal(completed.headers.get('referrer-policy'), 'no-referrer');
  if (outcome !== 'denied') assert.equal(statSync(session).mode & 0o777, 0o600);

  const page = await fetch(new URL('/complete', callback), { redirect: 'manual' });
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  if (outcome === 'guide') {
    assert.equal(page.status, 303);
    assert.equal(page.headers.get('location'), 'https://docs.spitzli.cloud/developers/local-development');
  } else {
    assert.equal(page.status, outcome === 'denied' ? 400 : 200);
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'; style-src 'sha256-/);
    const html = await page.text();
    assert.match(html, outcome === 'denied' ? /Sign-in didn’t complete/ : /You're signed in/);
    const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1];
    assert(css);
    assert(page.headers.get('content-security-policy')?.includes(`sha256-${createHash('sha256').update(css).digest('base64')}`));
    const state = browser.searchParams.get('state');
    assert(state && !html.includes(state) && !html.includes('qualification-code'));
    assert(!html.includes(TEST_TOKEN ?? 'fixture-no-token'));
  }
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    diagnostics += decoder.decode(next.value, { stream: true });
  }
  diagnostics += decoder.decode();
  reader.releaseLock();
  assert.equal(await login.exited, outcome === 'denied' ? 1 : 0);
  if (outcome !== 'denied') assert.match(diagnostics, /Signed in as /);
}

const saved = [...common, '--session-file', session];
const human = ['--endpoint', endpoint, '--ca-file', TEST_CA, '--session-file', session];
const list = async () => {
  const values: unknown = JSON.parse((await run([...saved, 'auth', 'list'])).out);
  assert(Array.isArray(values));
  return values.map(asRecord);
};

try {
  assert.match((await run(['apps', 'update', '--help'])).out, /--expected-generation/);
  assert.match((await run(['completions', 'bash'])).out, /spitzli/);
  const alias = await run([...saved, 'login', 'alice@example.test', '--no-browser',
    '--issuer', issuer.url.origin + '/', '--client-id', 'spitzli-native-test'], 1);
  assert.match(alias.error, /canonical OIDC issuer/);
  const mismatch = await run([...saved, 'login', 'alice@example.test', '--no-browser',
    '--issuer', issuer.url.origin + '/tenant', '--client-id', 'spitzli-native-test'], 1);
  assert.match(mismatch.error, /identity issuer mismatch/);
  await signIn('alice@example.test');
  const accountOutput = (await run([...human, 'auth', 'list'])).out;
  assert.match(accountOutput, /ACTIVE\s+ACCOUNT\s+SESSION/);
  assert.match(accountOutput, /\*\s+alice@example.test\s+Ready/);
  assert(!accountOutput.includes(TEST_TOKEN) && !accountOutput.includes('\x1b'));

  const defaults = async () => asRecord(JSON.parse((await run([...saved, 'config', 'list'])).out));
  const readDefault = ['apps', 'list'];
  assert.match((await run([...saved, ...readDefault], 1)).error, /config set project/);
  assert.match((await run([...saved, 'config', 'set', 'project', '01'], 1)).error, /positive signed 64-bit/);
  await run([...saved, 'config', 'set', 'workspace', '123']);
  assert.match((await run([...human, 'config', 'set', 'project', TEST_PROJECT])).error,
    /Default project:/);
  const contextOutput = (await run([...human, 'config', 'list'])).out;
  assert.match(contextOutput, /Workspace\s+123/);
  assert(contextOutput.includes(TEST_PROJECT));
  assert.deepEqual(await defaults(), { project: TEST_PROJECT, workspace: '123' });
  await run([...saved, 'config', 'set', 'workspace', '123']);
  await run([...saved, ...readDefault]);
  assert.equal(asRecord(JSON.parse((await run([...saved, ...readDefault, '--project', TEST_NEIGHBOR], 1)).error)).grpcCode,
    'PermissionDenied');
  assert.equal(asRecord(JSON.parse((await run([...saved, ...readDefault], 1, TEST_NEIGHBOR)).error)).grpcCode,
    'PermissionDenied');
  await run([...saved, ...readDefault, '--project', TEST_PROJECT], 0, TEST_NEIGHBOR);
  assert.deepEqual(await defaults(), { project: TEST_PROJECT, workspace: '123' });

  const deploy = ['deploy', '--project', TEST_PROJECT, '--name', 'rust-cli-app', '--image', image, '--idempotency-key', 'rust-cli-deploy'];
  const first = await run([...saved, deploy[0]!, ...deploy.slice(3), '--wait']);
  const rows = first.out.trim().split('\n').map(line => asRecord(JSON.parse(line)));
  const receipt = rows[0];
  assert(receipt && rows.length > 1);
  const operation = asRecord(receipt.operation).value;
  assert.equal(typeof operation, 'string');
  const last = rows.at(-1);
  assert(last);
  assert.equal(asRecord(last.operation).state, 'OPERATION_STATE_SUCCEEDED');
  const appOutput = (await run([...human, 'apps', 'list'])).out;
  assert.match(appOutput, /APP\s+ID\s+STATUS\s+REPLICAS/);
  assert.match(appOutput, /rust-cli-app\s+\d+\s+Ready/);
  const operationOutput = (await run([...human, 'operations', 'get', '--operation', String(operation)])).out;
  assert.match(operationOutput, /Status\s+Succeeded/);
  assert.equal(typeof last.cursor, 'number');

  const replay = await run([...common, '--token-file', token, ...deploy]);
  assert.deepEqual(JSON.parse(replay.out), receipt);
  const resume = await run([...common, '--token-file', token, 'operations', 'watch',
    '--project', TEST_PROJECT, '--operation', String(operation), '--after', String(last.cursor)]);
  assert.equal(resume.out, '');

  const changed = deploy.map(item => item === 'rust-cli-app' ? 'rust-cli-changed' : item);
  const conflict = asRecord(JSON.parse((await run([...common, '--token-file', token, ...changed], 1)).error));
  assert.equal(asRecord(conflict.failure).code, 'FAILURE_CODE_IDEMPOTENCY_CONFLICT');
  const forbidden = asRecord(JSON.parse((await run([...common, '--token-file', other, 'apps', 'list', '--project', TEST_PROJECT], 1)).error));
  assert.equal(forbidden.grpcCode, 'PermissionDenied');
  const wrongEndpoint = await run(['--endpoint', 'https://other.invalid', '--session-file', session, 'apps', 'list', '--project', TEST_PROJECT], 1);
  assert.match(wrongEndpoint.error, /another endpoint/);
  await signIn('denied@example.test', 'denied');
  assert.equal((await list()).length, 1);
  await signIn('bob@example.test', 'guide');
  const multi = await list();
  assert.equal(multi.length, 2);
  assert.equal(multi.find(account => account.active === true)?.account, 'bob@example.test');
  assert.deepEqual(await defaults(), { project: null, workspace: null });
  await run([...saved, '--account', 'alice@example.test', ...readDefault]);
  assert(!JSON.stringify(multi).includes(TEST_TOKEN) && !JSON.stringify(multi).includes(TEST_OTHER_TOKEN));
  const read = ['apps', 'list', '--project', TEST_PROJECT];
  await run([...saved, ...read], 1);
  await run([...saved, '--account', 'alice@example.test', ...read]);
  assert.equal((await list()).find(account => account.active === true)?.account, 'bob@example.test');
  await run([...saved, 'config', 'set', 'account', 'alice@example.test']);
  await run([...saved, ...read]);
  assert.deepEqual(await defaults(), { project: TEST_PROJECT, workspace: '123' });
  await run([...saved, 'config', 'set', 'workspace', '456']);
  assert.deepEqual(await defaults(), { project: null, workspace: '456' });
  await run([...saved, 'config', 'set', 'project', TEST_PROJECT]);
  await signIn('alice@example.test');
  assert.deepEqual(await defaults(), { project: TEST_PROJECT, workspace: '456' });
  await run([...saved, 'config', 'unset', 'project']);
  assert.deepEqual(await defaults(), { project: null, workspace: '456' });
  await run([...saved, 'auth', 'logout', 'bob@example.test']);
  assert.deepEqual((await list()).map(account => account.account), ['alice@example.test']);
  await run([...saved, 'auth', 'logout']);
  assert.deepEqual(await list(), []);
  console.log('Rust CLI PKCE login, multiple accounts, TLS deploy, replay, streaming, typed errors, and project isolation passed');
} finally {
  login?.kill();
  await issuer.stop(true);
  rmSync(directory, { recursive: true, force: true });
}
