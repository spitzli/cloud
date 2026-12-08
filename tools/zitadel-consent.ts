import { randomBytes } from 'node:crypto';
import { asRecord } from '../tests/client';

export const readScope = 'apps.read';
export const zitadelRoleScope = (action: string) => `urn:zitadel:iam:org:project:role:${action}`;
export const sandboxLoginScopes = (audience: string, actions: readonly string[], includeEmail = false, includeResourceOwner = false) => [
  'openid', ...(includeEmail ? ['email'] : []), ...(includeResourceOwner ? ['urn:zitadel:iam:user:resourceowner'] : []),
  ...actions.map(zitadelRoleScope), `urn:zitadel:iam:org:project:id:${audience}:aud`,
];

type Session = { sessionId: string; sessionToken: string };
type Login = { authPath: string; expires: number; session?: Session };

// Loopback fixture for a single registered MCP client and a synthetic Zitadel user.
export function startZitadelConsent(settings: {
  issuer: string;
  loginCredential: string;
  audience: string;
  login: string;
  subject: string;
  additionalUser?: { login: string; subject: string };
  redirectUri: string;
  actions: readonly string[];
  includeEmail?: boolean;
  includeResourceOwner?: boolean;
}) {
  if ((!settings.actions.length && !settings.includeEmail) || !settings.actions.every(action => /^[a-z][a-z0-9._]*$/.test(action))) {
    throw new Error('Invalid sandbox consent actions');
  }
  const allowedScopes = sandboxLoginScopes(settings.audience, settings.actions, settings.includeEmail, settings.includeResourceOwner);
  const heading = settings.includeEmail ? 'Allow Sandbox Account to verify your email?' : 'Allow Sandbox MCP to use these permissions?';
  const callbackOrigin = new URL(settings.redirectUri).origin;
  const logins = new Map<string, Login>();
  let clientId: string | undefined;

  async function zitadel(path: string, input?: unknown) {
    const response = await fetch(settings.issuer + path, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${settings.loginCredential}`, 'content-type': 'application/json' },
      body: input === undefined ? undefined : JSON.stringify(input),
      redirect: 'error', signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Zitadel ${input === undefined ? 'GET' : 'POST'} ${path.split('/').slice(0, 4).join('/')} returned ${response.status}`);
    return asRecord(await response.json());
  }

  async function finish(authPath: string, input: { session: Session } | { error: { error: string; errorDescription?: string } }) {
    const result = await zitadel(authPath, input);
    if (typeof result.callbackUrl !== 'string') throw new Error('Zitadel omitted the consent callback');
    const callback = new URL(result.callbackUrl);
    if (`${callback.origin}${callback.pathname}` !== settings.redirectUri) throw new Error('Unexpected consent callback URI');
    return new Response(null, { status: 303, headers: { location: callback.href, 'cache-control': 'no-store' } });
  }

  function page(title: string, body: string, cookie?: string) {
    const headers = new Headers({
      'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'same-origin',
      'content-security-policy': `default-src 'none'; form-action 'self' ${callbackOrigin}; frame-ancestors 'none'; base-uri 'none'`,
    });
    if (cookie) headers.set('set-cookie', `sandbox_login=${cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=120`);
    return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><main><h1>${title}</h1>${body}</main></html>`, { headers });
  }

  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request, server) {
      const { pathname, searchParams } = new URL(request.url);
      if (request.method === 'GET' && pathname === '/login') {
        const id = searchParams.get('authRequest');
        if (!id || !/^[\w-]{1,200}$/.test(id) || !clientId) return new Response(null, { status: 400 });
        const authPath = `/v2/oidc/auth_requests/${id}`;
        const auth = asRecord((await zitadel(authPath)).authRequest);
        if (auth.clientId !== clientId || auth.redirectUri !== settings.redirectUri) {
          return new Response(null, { status: 403 });
        }
        const scopes = auth.scope;
        if (!Array.isArray(scopes) || scopes.length !== allowedScopes.length
            || !allowedScopes.every(scope => scopes.includes(scope))) {
          return finish(authPath, { error: { error: 'ERROR_REASON_INVALID_SCOPE', errorDescription: 'MCP login profile rejected these scopes' } });
        }
        const cookie = randomBytes(32).toString('base64url');
        for (const [key, login] of logins) if (login.expires <= Date.now()) logins.delete(key);
        logins.set(cookie, { authPath, expires: Date.now() + 120_000 });
        return page('Sign in to Zitadel', `<form method="post" action="/login">
          <label>Login <input name="login" autocomplete="username" required></label>
          <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
          <button type="submit">Sign in</button></form>`, cookie);
      }

      if (request.method !== 'POST' || !['/login', '/consent'].includes(pathname)) return new Response(null, { status: 404 });
      if (request.headers.get('origin') !== server.url.origin) return new Response(null, { status: 403 });
      const cookie = request.headers.get('cookie')?.match(/(?:^|;\s*)sandbox_login=([\w-]+)/)?.[1];
      const login = cookie && logins.get(cookie);
      if (!cookie || !login || login.expires <= Date.now()) return new Response(null, { status: 409 });
      const fields = await request.formData();
      if (pathname === '/login') {
        const password = fields.get('password');
        const name = fields.get('login');
        const subject = name === settings.login ? settings.subject
          : settings.additionalUser?.login === name ? settings.additionalUser.subject : undefined;
        if (login.session || !subject || typeof password !== 'string') {
          return new Response(null, { status: 403 });
        }
        const session = await zitadel('/v2/sessions', { checks: { user: { userId: subject }, password: { password } } });
        if (typeof session.sessionId !== 'string' || typeof session.sessionToken !== 'string') {
          throw new Error('Zitadel omitted the authenticated session');
        }
        login.session = { sessionId: session.sessionId, sessionToken: session.sessionToken };
        const permissions = settings.actions.map(action => `<li><code>${action}</code></li>`).join('');
        return page(heading, `${permissions ? `<ul>${permissions}</ul>` : ''}
          <form method="post" action="/consent">
          <button name="decision" value="allow">Allow</button>
          <button name="decision" value="deny">Deny</button></form>`);
      }
      const decision = fields.get('decision');
      if (!login.session || (decision !== 'allow' && decision !== 'deny')) return new Response(null, { status: 403 });
      logins.delete(cookie);
      return finish(login.authPath, decision === 'allow' ? { session: login.session } : { error: { error: 'ERROR_REASON_ACCESS_DENIED' } });
    },
  });

  return { server, heading, bind(id: string) { clientId = id; } };
}
