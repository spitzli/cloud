import { createHash, randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { asRecord, rpcMeta } from '../tests/client';
import { sandboxLoginScopes } from './zitadel-consent';

const basePath = '/ui/v2/login';

export async function testMcpLogin(settings: {
  origin: string;
  issuer: string;
  redirectUri: string;
  audience: string;
  clientId: string;
  otherClientId: string;
  login: string;
  password: string;
  screenshot?: string;
  mobileScreenshot?: string;
  core: string;
  firstProject: string;
  secondProject: string;
  firstProjectName: string;
  secondProjectName: string;
  ownerToken: string;
}) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: 'en-US' });
    page.setDefaultTimeout(10_000);
    const consent = `${settings.origin}${basePath}/mcp-consent`;
    const authorization = (prompt: string, extra = '', clientId = settings.clientId) => {
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const url = new URL('/oauth/v2/authorize', settings.issuer);
      url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: settings.redirectUri, response_type: 'code',
        scope: [...sandboxLoginScopes(settings.audience, ['apps.read']), extra].filter(Boolean).join(' '),
        prompt, state, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      }).toString();
      if (!prompt) url.searchParams.delete('prompt');
      return { url, state, verifier };
    };
    const callback = async (state: string) => {
      await page.waitForURL(url => `${url.origin}${url.pathname}` === settings.redirectUri);
      const result = new URL(page.url());
      if (result.searchParams.get('state') !== state) throw new Error('Branded login changed OAuth state');
      return result.searchParams;
    };
    const exchange = async (code: string, verifier: string, clientId = settings.clientId, direct = false) => {
      const endpoint = direct ? new URL('/oauth/v2/token', settings.issuer) : new URL(`${basePath}/mcp-token`, settings.origin);
      const token = await fetch(endpoint, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code', client_id: clientId, redirect_uri: settings.redirectUri,
          code, code_verifier: verifier,
        }),
      });
      const reply = asRecord(await token.json());
      const jwt = reply.access_token;
      if (!token.ok || typeof jwt !== 'string') {
        const error = typeof reply.error === 'string' ? reply.error : 'unknown';
        throw new Error(`OAuth code exchange failed with HTTP ${token.status} (${error})`);
      }
      return { jwt, expiresIn: reply.expires_in, claims: asRecord(JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString())) };
    };
    const hasMcpGrant = (claims: Record<string, unknown>) =>
      (Array.isArray(claims.aud) ? claims.aud.includes(settings.audience) : claims.aud === settings.audience)
      && typeof claims.scope === 'string' && claims.scope.split(' ').includes('apps.read');
    const denied = async (prompt: string, expected: string, extra?: string) => {
      const attempt = authorization(prompt, extra);
      await page.goto(attempt.url.href, { waitUntil: 'domcontentloaded' });
      const reply = await callback(attempt.state);
      if (reply.get('error') !== expected || reply.has('code')) {
        throw new Error(`Branded MCP OAuth rejection expected ${expected}`);
      }
    };
    await denied('none', 'consent_required');
    await denied('consent', 'invalid_scope', 'offline_access');
    await denied('consent', 'invalid_scope', 'urn:zitadel:iam:org:project:role:apps.create');

    const allowed = authorization('');
    await page.goto(allowed.url.href, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('username-text-input').fill(settings.login);
    await page.getByTestId('submit-button').click();
    await page.getByTestId('password-text-input').fill(settings.password);
    await page.getByTestId('submit-button').click();
    await page.waitForURL(url => `${url.origin}${url.pathname}` === consent);
    await page.getByRole('heading', { name: 'Connect Sandbox MCP?' }).waitFor();
    await page.getByText('Read apps and deployments').waitFor();
    const pickProject = async (project: string) => {
      const name = project === settings.firstProject ? settings.firstProjectName : settings.secondProjectName;
      await page.getByText(name, { exact: true }).click();
      if (!await page.getByRole('checkbox', { name, exact: true }).isChecked()) {
        throw new Error('Named project could not be selected');
      }
    };
    if (!await page.getByRole('button', { name: 'Allow access' }).isDisabled()
        || await page.getByText(settings.firstProject, { exact: false }).count()
        || await page.getByText(settings.secondProject, { exact: false }).count()
        || await page.locator('.spitzli-project-option__icon--globe svg').count() !== 1
        || await page.locator('.spitzli-project-option__icon--cube svg').count() !== 1) {
      throw new Error('Project names, icons or default selection state were incorrect');
    }
    await pickProject(settings.firstProject);
    const rendered = await page.request.get(page.url());
    if (!rendered.headers()['content-security-policy']?.includes("frame-ancestors 'none'")
        || !rendered.headers()['content-security-policy']?.includes("base-uri 'none'")
        || rendered.headers()['referrer-policy'] !== 'same-origin'
        || !rendered.headers()['cache-control']?.includes('no-store')) {
      throw new Error('Branded consent page lacks security headers');
    }
    if (settings.screenshot) await page.screenshot({ path: settings.screenshot });
    if (settings.mobileScreenshot) {
      await page.setViewportSize({ width: 390, height: 844 });
      if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)) {
        throw new Error('MCP consent overflows the mobile viewport');
      }
      await page.screenshot({ path: settings.mobileScreenshot, fullPage: true });
      await page.setViewportSize({ width: 1280, height: 720 });
    }
    const view = Object.fromEntries(new URL(page.url()).searchParams);
    const readForm = async (decision: 'allow' | 'deny', project = settings.firstProject) => ({
      ...Object.fromEntries(new URL(page.url()).searchParams),
      proof: await page.locator(`[data-consent-decision="${decision}"] input[name="proof"]`).inputValue(),
      project,
    });
    const form = await readForm('allow');
    const submit = (origin: string, data = form) => page.request.post(`${consent}/decision`, {
      headers: { origin }, form: { ...data, decision: 'allow' }, maxRedirects: 0,
    });
    if ((await submit('https://unrelated.example')).status() !== 403) throw new Error('Foreign origin reached MCP consent');
    const tampered = await submit(settings.origin, { ...form, proof: 'invalid' });
    if (tampered.status() !== 303 || tampered.headers().location !== consent) {
      throw new Error('Invalid MCP proof produced a callback');
    }
    const viewReplay = await submit(settings.origin, { ...form, proof: view.proof ?? '' });
    const wrongDecision = await submit(settings.origin, await readForm('deny'));
    if ([viewReplay, wrongDecision].some(reply => reply.status() !== 303 || reply.headers().location !== consent)) {
      throw new Error('A view or deny proof authorized an approval');
    }
    const [post] = await Promise.all([
      page.waitForResponse(response => response.url() === `${consent}/decision` && response.request().method() === 'POST'),
      page.getByRole('button', { name: 'Allow access' }).click(),
    ]);
    if (post.status() !== 303 || post.headers().location === consent) {
      throw new Error(`Branded MCP consent declined the browser POST (HTTP ${post.status()})`);
    }
    const approved = await callback(allowed.state);
    const code = approved.get('code');
    if (!code || approved.has('error')) throw new Error('Branded consent did not issue an authorization code');
    const approveProject = async (...projects: string[]) => {
      const attempt = authorization('');
      await page.goto(attempt.url.href, { waitUntil: 'domcontentloaded' });
      await page.waitForURL(url => `${url.origin}${url.pathname}` === consent);
      for (const project of projects) await pickProject(project);
      await page.getByRole('button', { name: 'Allow access' }).click();
      const approved = await callback(attempt.state);
      const code = approved.get('code');
      if (!code) throw new Error('Project consent did not produce an authorization code');
      return { code, verifier: attempt.verifier };
    };
    const secondCode = await approveProject(settings.secondProject);
    const second = await exchange(secondCode.code, secondCode.verifier);
    const first = await exchange(code, allowed.verifier);
    if ([first, second].some(token => token.claims.scope !== 'apps.read' || !hasMcpGrant(token.claims)
        || typeof token.expiresIn !== 'number' || token.expiresIn > 900)) {
      throw new Error('The approved MCP token did not have the read-only resource scope');
    }
    const readApp = async (jwt: string, project: string, app?: string) => {
      const name = app === undefined ? 'apps_v1_list' : 'apps_v1_get';
      const response = await fetch(`${settings.core}/mcp`, { method: 'POST', headers: {
        authorization: `Bearer ${jwt}`, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name,
      }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name, arguments: { project: { value: project }, ...(app !== undefined ? { app: { value: app } } : {}) }, _meta: rpcMeta,
      } }) });
      if (!response.ok) return false;
      const result = asRecord(asRecord(await response.json()).result);
      return Boolean(result.structuredContent) && !result.isError;
    };
    if (!await readApp(first.jwt, settings.firstProject, '6101')
        || !await readApp(first.jwt, settings.firstProject)
        || await readApp(first.jwt, settings.secondProject)
        || !await readApp(second.jwt, settings.secondProject, '6102')
        || await readApp(first.jwt, settings.secondProject, '6102')
        || await readApp(second.jwt, settings.firstProject, '6101')) {
      throw new Error('Reverse code exchange widened or switched the MCP project grants');
    }
    const bothCode = await approveProject(settings.firstProject, settings.secondProject);
    const both = await exchange(bothCode.code, bothCode.verifier);
    if (!await readApp(both.jwt, settings.firstProject, '6101') || !await readApp(both.jwt, settings.secondProject, '6102')) {
      throw new Error('A multi-project grant did not preserve both explicit selections');
    }

    const directCode = await approveProject(settings.firstProject);
    const unbound = await exchange(directCode.code, directCode.verifier, settings.clientId, true);
    if (!hasMcpGrant(unbound.claims) || await readApp(unbound.jwt, settings.firstProject, '6101')) {
      throw new Error('A direct issuer exchange bypassed the Core token binding');
    }
    const owner = { authorization: `Bearer ${settings.ownerToken}` };
    const delegationUrl = `${settings.core}/v1/account/mcp-delegations`;
    const listed = await fetch(delegationUrl, { headers: owner });
    const records: unknown = await listed.json();
    if (!listed.ok || !Array.isArray(records)) throw new Error('The user could not list their MCP delegations');
    const firstGrant = records.map(asRecord).find(record => record.active === true
      && Array.isArray(record.projectIds) && record.projectIds.length === 1 && record.projectIds[0] === settings.firstProject);
    if (typeof firstGrant?.id !== 'string'
        || (await fetch(`${delegationUrl}/${firstGrant.id}`, { method: 'DELETE', headers: owner })).status !== 204
        || await readApp(first.jwt, settings.firstProject, '6101')
        || await readApp(first.jwt, settings.firstProject)
        || !await readApp(second.jwt, settings.secondProject, '6102')) {
      throw new Error('MCP revocation affected the wrong authorization or failed to take effect');
    }
    const replay = await submit(settings.origin);
    if (replay.status() !== 303 || replay.headers().location !== consent) throw new Error('MCP consent replay produced a callback');
    await denied('none', 'consent_required');

    const other = authorization('', '', settings.otherClientId);
    await page.goto(other.url.href, { waitUntil: 'domcontentloaded' });
    const otherReply = await callback(other.state);
    const otherCode = otherReply.get('code');
    // Zitadel may strip the MCP project scope before the other app reaches Login V2.
    if (otherCode ? hasMcpGrant((await exchange(otherCode, other.verifier, settings.otherClientId)).claims)
        : otherReply.get('error') !== 'unauthorized_client') {
      throw new Error('An unrelated client could authorize MCP access');
    }

    const refused = authorization('');
    await page.goto(refused.url.href, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(url => `${url.origin}${url.pathname}` === consent);
    await page.getByRole('button', { name: 'Deny', exact: true }).click();
    const deniedReply = await callback(refused.state);
    if (deniedReply.get('error') !== 'access_denied' || deniedReply.has('code')) {
      throw new Error('Branded MCP rejection issued a code');
    }

    const concurrent = authorization('consent');
    await page.goto(concurrent.url.href, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(url => `${url.origin}${url.pathname}` === consent);
    const [pendingAllow, pendingDeny] = await Promise.all([readForm('allow'), readForm('deny')]);
    const raced = await Promise.all([
      submit(settings.origin, pendingAllow),
      page.request.post(`${consent}/decision`, {
        headers: { origin: settings.origin }, form: { ...pendingDeny, decision: 'deny' }, maxRedirects: 0,
      }),
    ]);
    const callbacks = raced.map(reply => reply.headers().location)
      .filter((location): location is string => Boolean(location?.startsWith(`${settings.redirectUri}?`)));
    const replicas = new Set(raced.map(reply => reply.headers()['x-test-login-replica']));
    if (replicas.size !== 2 || replicas.has(undefined)
        || callbacks.length !== 1 || new URL(callbacks[0] ?? '').searchParams.get('state') !== concurrent.state) {
      throw new Error('Concurrent MCP decisions across replicas did not produce exactly one callback');
    }
  } finally {
    await browser.close();
  }
}
