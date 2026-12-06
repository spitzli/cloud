import { generateKeyPairSync, sign } from 'node:crypto';

// Disposable external issuer. The Core discovers its public key over HTTP.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'sandbox', alg: 'RS256', use: 'sig' };
export const apiAudience = 'sandbox-cloud';
export const mcpAudience = 'sandbox-mcp';
export const allScopes = 'apps.create apps.read apps.update apps.delete';

export function startIssuer() {
  let available = true;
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
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  const origin: string = server.url.origin;
  const token = (subject: string, audience: string, scope?: string, lifetime = 300) => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: jwk.kid, typ: 'at+jwt' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({
      iss: origin, sub: subject, aud: audience, scope, exp: Math.floor(Date.now() / 1000) + lifetime,
    })).toString('base64url');
    const body = `${header}.${payload}`;
    return `${body}.${sign('sha256', Buffer.from(body), privateKey).toString('base64url')}`;
  };
  return { origin, token, setAvailable: (next: boolean) => { available = next; }, stop: () => server.stop(true) };
}
