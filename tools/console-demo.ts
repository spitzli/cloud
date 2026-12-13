import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startMailDemo } from './mail-demo';
import { createConsole } from '../apps/console/server';
import { escaping, page } from '../apps/console/view';

type Context = {
  dir: string;
  network: string;
  suffix: string;
  issuer: string;
  loginPort: number;
  server: string;
  adminDsn: string;
  smtpTls: { certificateFile: string; keyFile: string };
  launch: (command: string[], extra: Record<string, string>) => Promise<{ kill(signal?: 'SIGTERM'): void }>;
  coreEnv: Record<string, string>;
  env: NodeJS.ProcessEnv;
  run: (command: string[], extra?: Record<string, string>) => string;
  port: () => Promise<number>;
  until: (label: string, ready: () => Promise<boolean>) => Promise<void>;
  admin: (path: string, method: string, body?: unknown) => Promise<Response>;
  field: (response: Response, field: string) => Promise<string>;
};

export async function startConsoleDemo(ctx: Context) {
  const { dir, issuer, admin, field, run, until } = ctx;
  const login = 'spitzli-rebuild-login-' + ctx.suffix;
  const loginImage = 'spitzli.local/identity/zitadel-login:v4.21.0-spitzli.14';
  try {
    run(['docker', 'image', 'inspect', loginImage]);
  } catch {
    throw new Error(`Build the local login image first with ./apps/login/build.sh ${loginImage}`);
  }
  const cleanups: (() => void | Promise<void>)[] = [];
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup(); } catch { /* Continue cleaning up other demo services. */ }
    }
  }

  try {
    const delivery = await startMailDemo(ctx, { network: ctx.network, tls: ctx.smtpTls });
    cleanups.push(delivery.stop);
    const mailbox = delivery.mailbox;
    if (!delivery.smtpAccess) throw new Error('Zitadel SMTP ingress is unavailable');
    const smtp = await field(await admin('/admin/v1/email/smtp', 'POST', {
      description: 'Spitzli Core local mail ingress',
      senderAddress: delivery.sender,
      senderName: 'Spitzli Cloud Demo',
      host: delivery.smtpAccess.host,
      user: delivery.smtpAccess.user,
      tls: true,
      plain: { password: delivery.smtpAccess.password },
    }), 'id');
    if (!(await admin(`/admin/v1/email/${smtp}/_activate`, 'POST', {})).ok) {
      throw new Error('Zitadel could not activate the local demo mailbox');
    }
    const organization = await field(await admin('/v2/organizations', 'POST', { name: 'Cloud Demo' }), 'organizationId');
    const loginSubject = await field(await admin('/management/v1/users/machine', 'POST', {
      userName: 'demo-login', name: 'Demo Login v2',
    }), 'userId');
    if (!(await admin('/admin/v1/members', 'POST', { userId: loginSubject, roles: ['IAM_LOGIN_CLIENT'] })).ok) {
      throw new Error('Zitadel could not authorize the demo login client');
    }
    const loginToken = await field(await admin(`/v2/users/${loginSubject}/pats`, 'POST', {
      expirationDate: new Date(Date.now() + 86_400_000).toISOString(),
    }), 'token');
    const trusted = await admin('/admin/v1/trusted_domains', 'POST', { domain: 'localhost' });
    if (!trusted.ok) throw new Error(`Zitadel could not trust the local demo login host (${trusted.status})`);

    const loginOrigin = `http://localhost:${ctx.loginPort}`;
    const innerPort = await ctx.port();
    const edge = Bun.serve({
      hostname: '127.0.0.1', port: ctx.loginPort,
      async fetch(request) {
        const url = new URL(request.url);
        const headers = new Headers(request.headers);
        headers.set('accept-encoding', 'identity');
        headers.set('x-zitadel-instance-host', new URL(issuer).host);
        headers.set('x-zitadel-public-host', new URL(loginOrigin).host);
        headers.set('x-forwarded-host', new URL(loginOrigin).host);
        headers.set('x-forwarded-proto', 'http');
        try {
          return await fetch(`http://127.0.0.1:${innerPort}${url.pathname}${url.search}`, {
            method: request.method, headers, body: request.body, redirect: 'manual',
          });
        } catch {
          return new Response(null, { status: 502 });
        }
      },
    });
    cleanups.push(async () => { await edge.stop(true); });
    run(['docker', 'run', '--detach', '--rm', '--name', login, '--network', 'host',
      '-e', 'PORT', '-e', 'HOSTNAME', '-e', 'ZITADEL_API_URL', '-e', 'ZITADEL_SERVICE_USER_TOKEN',
      '-e', 'ZITADEL_SESSION_COOKIE_SECRET', '-e', 'EMAIL_VERIFICATION', '-e', 'OTEL_SDK_DISABLED', loginImage], {
      PORT: String(innerPort), HOSTNAME: '127.0.0.1', ZITADEL_API_URL: issuer,
      ZITADEL_SERVICE_USER_TOKEN: loginToken, ZITADEL_SESSION_COOKIE_SECRET: randomBytes(48).toString('base64url'),
      EMAIL_VERIFICATION: 'true', OTEL_SDK_DISABLED: 'true',
    });
    cleanups.push(() => { run(['docker', 'stop', '-t', '2', login]); });
    await until('branded demo login', async () => (await fetch(`${loginOrigin}/ui/v2/login/ready`)).ok);

    const consolePort = await ctx.port();
    const origin = `http://localhost:${consolePort}`;
    async function client(name: string, callback: string) {
      const audience = await field(await admin('/management/v1/projects', 'POST', { name }), 'id');
      const clientId = await field(await admin(`/management/v1/projects/${audience}/apps/oidc`, 'POST', {
        name, appType: 'OIDC_APP_TYPE_NATIVE', authMethodType: 'OIDC_AUTH_METHOD_TYPE_NONE',
        redirectUris: [origin + callback], responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
        grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE'], accessTokenType: 'OIDC_TOKEN_TYPE_JWT',
        devMode: true, skipNativeAppSuccessPage: true,
        loginVersion: { loginV2: { baseUri: `${loginOrigin}/ui/v2/login/` } },
      }), 'clientId');
      return { audience, clientId };
    }
    const account = await client('Demo Console Account', '/api/account/callback');
    const product = await client('Demo Console Product', '/api/auth/callback');
    const configPath = resolve(dir, 'console-demo-core.yml');
    writeFileSync(configPath, JSON.stringify({
      accounts: {
        audience: account.audience, client_id: account.clientId, userinfo_url: `${issuer}/oidc/v1/userinfo`,
        required_userinfo_claim: { name: 'urn:zitadel:iam:user:resourceowner:id', value: organization },
        self_service_registration: true,
      },
    }), { mode: 0o600 });
    const corePort = await ctx.port();
    const coreOrigin = `http://127.0.0.1:${corePort}`;
    const core = Bun.spawn([ctx.server, '--config', configPath, 'api'], {
      env: {
        ...ctx.env, ...ctx.coreEnv, CLOUD_ISSUER: issuer, CLOUD_HTTP_LISTEN: `127.0.0.1:${corePort}`,
        CLOUD_PUBLIC_ORIGIN: coreOrigin, CLOUD_API_AUDIENCE: product.audience,
        CLOUD_MCP_AUDIENCE: 'console-demo-unused', CLOUD_GRPC_DISABLED: '1',
      },
      stdout: 'inherit', stderr: 'inherit',
    });
    cleanups.push(async () => { core.kill('SIGTERM'); await core.exited; });
    await until('demo account Core', async () => (await fetch(`${coreOrigin}/healthz`)).ok);

    const audienceScope = (id: string) => `urn:zitadel:iam:org:project:id:${id}:aud`;
    const console = createConsole({
      origin, coreOrigin, issuer, clientId: product.clientId, scopes: `openid ${audienceScope(product.audience)}`,
      bind: '127.0.0.1', port: consolePort, key: randomBytes(32),
      accounts: {
        clientId: account.clientId,
        scopes: `openid email urn:zitadel:iam:user:resourceowner ${audienceScope(account.audience)}`,
        registrationOrganization: organization,
      },
    });
    const listener = Bun.serve({
      hostname: '127.0.0.1', port: consolePort, maxRequestBodySize: 4096,
      fetch(request) {
        if (request.method === 'GET' && new URL(request.url).pathname === '/') {
          return page('Registrierungsdemo', `<section><p>Erstelle ein Testkonto, bestätige seine E-Mail im Testpostfach und öffne deinen persönlichen Workspace.</p><nav><a href="/register">Konto erstellen</a><a href="/account/sign-in">Anmelden</a><a href="${escaping(mailbox)}">Testpostfach öffnen</a></nav></section>`);
        }
        return console(request);
      },
    });
    cleanups.push(async () => { await listener.stop(true); });
    return { origin, mailbox, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
