import { createHash, randomBytes } from 'node:crypto';
import { chromium, type Browser } from 'playwright';
import { asRecord } from '../tests/client';
import { sandboxLoginScopes, startZitadelConsent } from './zitadel-consent';

export async function zitadelPkce(settings: {
  issuer: string;
  register: (redirectUri: string, loginOrigin: string) => Promise<string>;
  audience: string;
  login: string;
  password: string;
  subject: string;
  additionalUser?: { login: string; subject: string };
  loginCredential: string;
  actions: readonly string[];
  includeEmail?: boolean;
  includeResourceOwner?: boolean;
  consentScreenshot?: string;
}) {
  const discovery = await fetch(`${settings.issuer}/.well-known/openid-configuration`);
  if (!discovery.ok) throw new Error('Zitadel OIDC discovery failed');
  const metadata = asRecord(await discovery.json());
  const endpoint = (key: string) => {
    const url = metadata[key];
    if (typeof url !== 'string' || new URL(url).origin !== settings.issuer) {
      throw new Error(`Unexpected Zitadel ${key}`);
    }
    return url;
  };

  const listener = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      return new URL(request.url).pathname === '/callback'
        ? new Response('OAuth callback received') : new Response(null, { status: 404 });
    },
  });
  const redirectUri = new URL('/callback', listener.url).href;
  let consent: ReturnType<typeof startZitadelConsent> | undefined;
  let browser: Browser | undefined;
  try {
    consent = startZitadelConsent({ ...settings, redirectUri });
    const loginOrigin = consent.server.url.origin;
    const clientId = await settings.register(redirectUri, loginOrigin);
    consent.bind(clientId);
    const heading = consent.heading;
    const activeBrowser = await chromium.launch();
    browser = activeBrowser;
    const authorize = async (decision: 'Allow' | 'Deny', extraScope = '', loginName = settings.login) => {
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const authorization = new URL(endpoint('authorization_endpoint'));
      authorization.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: [...sandboxLoginScopes(settings.audience, settings.actions, settings.includeEmail, settings.includeResourceOwner), extraScope]
          .filter(Boolean).join(' '),
        prompt: 'consent',
        state,
        code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      }).toString();
      const page = await activeBrowser.newPage();
      page.setDefaultTimeout(10_000);
      try {
        const redirect = (url: URL) => `${url.origin}${url.pathname}` === redirectUri;
        await page.goto(authorization.href);
        const submitConsent = () => page.request.post(`${loginOrigin}/consent`, {
          headers: { origin: loginOrigin }, form: { decision: 'allow' }, maxRedirects: 0,
        });
        if (!extraScope) {
          const current = new URL(page.url());
          if (current.origin !== loginOrigin) {
            const error = current.searchParams.get('error_description') ?? current.searchParams.get('error');
            throw new Error(`Zitadel did not use the MCP consent login (${current.pathname}, ${error ?? 'no OAuth error'})`);
          }
          if ((await submitConsent()).status() !== 403) throw new Error('Consent accepted without a Zitadel user session');
          await page.getByLabel('Login').fill(loginName);
          await page.getByLabel('Password').fill(settings.password);
          const [login] = await Promise.all([
            page.waitForResponse(response => response.url() === `${loginOrigin}/login` && response.request().method() === 'POST'),
            page.getByRole('button', { name: 'Sign in' }).click(),
          ]);
          if (!login.ok()) throw new Error(`Zitadel consent sign-in returned HTTP ${login.status()}`);
          await page.getByRole('heading', { name: heading }).waitFor();
          for (const action of settings.actions) await page.getByText(action, { exact: true }).waitFor();
          if (decision === 'Deny' && settings.consentScreenshot) {
            await page.screenshot({ path: settings.consentScreenshot, clip: { x: 0, y: 0, width: 728, height: 190 } });
          }
          await page.getByRole('button', { name: decision, exact: true }).click();
        }
        try {
          await page.waitForURL(redirect, { timeout: 8_000 });
        } catch (error) {
          const heading = (await page.getByRole('heading', { level: 1 }).allTextContents()).join(', ');
          throw new Error(`Zitadel browser login stopped at ${new URL(page.url()).pathname} (${heading})`, { cause: error });
        }
        const callback = new URL(page.url());
        if (callback.searchParams.get('state') !== state) throw new Error('Invalid Zitadel authorization callback state');
        if (!extraScope && (await submitConsent()).status() !== 409) throw new Error('Consent decision could be replayed');
        return { callback, verifier };
      } finally {
        await page.close();
      }
    };
    const exchange = ({ callback }: { callback: URL }, verifier: string) => {
      const code = callback.searchParams.get('code');
      if (!code || callback.searchParams.has('error')) throw new Error('Approved consent omitted its authorization code');
      return fetch(endpoint('token_endpoint'), {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code,
          code_verifier: verifier,
        }),
      });
    };

    const { callback: refused } = await authorize('Deny');
    if (refused.searchParams.get('error') !== 'access_denied' || refused.searchParams.has('code')) {
      throw new Error('Refused consent did not return access_denied without a code');
    }
    const { callback: excessive } = await authorize('Allow', 'profile');
    if (excessive.searchParams.get('error') !== 'invalid_scope' || excessive.searchParams.has('code')) {
      throw new Error('The read-only registration did not reject an unapproved scope');
    }
    const rejected = await exchange(await authorize('Allow'), randomBytes(32).toString('base64url'));
    if (rejected.status !== 400 || asRecord(await rejected.json()).error !== 'invalid_grant') {
      throw new Error('Zitadel did not reject the incorrect PKCE verifier');
    }
    const replayed = await authorize('Allow');
    const first = await exchange(replayed, replayed.verifier);
    if (!first.ok) throw new Error('Zitadel did not issue a token before the code replay check');
    await first.body?.cancel();
    const repeated = await exchange(replayed, replayed.verifier);
    if (repeated.ok) throw new Error('Zitadel accepted an already exchanged authorization code');
    const replayError = asRecord(await repeated.json()).error;
    if (repeated.status < 400 || repeated.status >= 500 || !['invalid_grant', 'invalid_request'].includes(String(replayError))) {
      throw new Error(`Unexpected Zitadel code replay response (${repeated.status} ${String(replayError)})`);
    }
    async function signIn(loginName: string) {
      const approved = await authorize('Allow', '', loginName);
      const issued = await exchange(approved, approved.verifier);
      if (!issued.ok) throw new Error(`Zitadel PKCE exchange returned HTTP ${issued.status}`);
      const { access_token: accessToken, id_token: idToken } = asRecord(await issued.json());
      if (typeof accessToken !== 'string' || typeof idToken !== 'string') throw new Error('Zitadel PKCE exchange omitted its tokens');
      return { accessToken, idToken };
    }
    const tokens = await signIn(settings.login);
    const additional = settings.additionalUser ? await signIn(settings.additionalUser.login) : undefined;
    return { ...tokens, additionalAccessToken: additional?.accessToken, clientId };
  } finally {
    await Promise.all([browser?.close(), consent?.server.stop(true), listener.stop(true)]);
  }
}
