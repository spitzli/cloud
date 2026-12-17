import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

export function privateGitFixture(root: string, cert: string, key: string, tokenFile: string) {
  const username = 'build-reader';
  const token = randomBytes(32).toString('hex');
  const authorization = `Basic ${Buffer.from(`${username}:${token}`).toString('base64')}`;
  let denied = 0;
  let authenticated = 0;
  let redirected = 0;
  let redirect = false;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    tls: { cert: Bun.file(cert), key: Bun.file(key) },
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/redirect-target') {
        redirected++;
        return new Response('unexpected redirect', { status: 403 });
      }
      if (request.headers.get('authorization') !== authorization) {
        denied++;
        return new Response('authentication required', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Git fixture"' } });
      }
      authenticated++;
      if (redirect) {
        return new Response(null, { status: 307, headers: { location: '/redirect-target' } });
      }
      if (!['/fixture.git/info/refs', '/fixture.git/git-upload-pack'].includes(url.pathname)) {
        return new Response(null, { status: 404 });
      }
      const input = new Uint8Array(await request.arrayBuffer());
      const cgi = Bun.spawnSync(['git', 'http-backend'], { stdin: input, stdout: 'pipe', stderr: 'ignore',
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
          GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers.get('content-type') ?? '',
          CONTENT_LENGTH: String(input.length), HTTP_GIT_PROTOCOL: request.headers.get('git-protocol') ?? '',
          HTTP_CONTENT_ENCODING: request.headers.get('content-encoding') ?? '',
          REMOTE_USER: username,
        } });
      const delimiter = cgi.stdout.indexOf('\r\n\r\n');
      if (cgi.exitCode !== 0 || delimiter < 0) return new Response(null, { status: 500 });
      const headers = new Headers();
      let status = 200;
      for (const line of cgi.stdout.subarray(0, delimiter).toString().split('\r\n')) {
        const colon = line.indexOf(':');
        if (colon < 1) continue;
        const name = line.slice(0, colon);
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === 'status') status = Number(value.slice(0, 3));
        else headers.append(name, value);
      }
      return new Response(new Uint8Array(cgi.stdout.subarray(delimiter + 4)), { status, headers });
    },
  });
  return {
    remote: { url: `https://127.0.0.1:${server.port}/fixture.git`, username, token_file: tokenFile, ca_file: cert },
    setCredentials(valid: boolean) {
      writeFileSync(tokenFile, valid ? token : randomBytes(32).toString('hex'), { mode: 0o600 });
    },
    setRedirect(value: boolean) { redirect = value; },
    counts: () => ({ denied, authenticated, redirected }),
    close: () => server.stop(true),
  };
}
