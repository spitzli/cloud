import { generateKeyPairSync, sign } from 'node:crypto';

// Disposable external issuer. The Core discovers its public key over HTTP.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'sandbox', alg: 'RS256', use: 'sig' };
export const apiAudience = 'sandbox-cloud';
export const mcpAudience = 'sandbox-mcp';
export const accountAudience = 'sandbox-account';
export const accountClient = 'sandbox-console-client';
export const allScopes = 'apps.create apps.read apps.update apps.delete';

export function startIssuer() {
  let available = true;
  const accountTokens = new Map<string, { sub: string; email_verified: boolean; email?: string }>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request): Response {
      if (!available) return new Response(null, { status: 503 });
      switch (new URL(request.url).pathname) {
        case '/.well-known/openid-configuration':
          return Response.json({ issuer: origin, jwks_uri: `${origin}/jwks` });
        case '/jwks':
          return Response.json({ keys: [jwk] });
        case '/userinfo': {
          const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
          const info = token && accountTokens.get(token);
          return info ? Response.json(info) : new Response(null, { status: 401 });
        }
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  const origin: string = server.url.origin;
  const token = (subject: string, audience: string | string[], scope?: string, lifetime = 300, claims?: Record<string, unknown>) => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: jwk.kid, typ: 'at+jwt' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({
      iss: origin, sub: subject, aud: audience, scope, exp: Math.floor(Date.now() / 1000) + lifetime, ...claims,
    })).toString('base64url');
    const body = `${header}.${payload}`;
    return `${body}.${sign('sha256', Buffer.from(body), privateKey).toString('base64url')}`;
  };
  function accountToken(subject: string, verified = true, claims: Record<string, unknown> = {}, email?: string) {
    const bearer = token(subject, accountAudience, 'openid email', 300, { azp: accountClient, ...claims });
    accountTokens.set(bearer, { sub: subject, email_verified: verified, email });
    return bearer;
  }
  return { origin, token, accountToken, setAvailable: (next: boolean) => { available = next; }, stop: () => server.stop(true) };
}
