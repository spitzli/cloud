import { timingSafeEqual } from 'node:crypto';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { installationUpdates, readUpdateSettings, UpdateConflict, type InstallationUpdates, type UpdateSnapshot } from './updates';
import type { Fetch } from '../console/auth';

const revision = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;
const headers = { 'cache-control': 'no-store' };

function loopback(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.href !== url.origin + '/') throw new Error('Expected a loopback update origin');
  return url.origin;
}

async function tokenFile(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 66) throw new Error('Invalid update controller token file');
    const token = (await handle.readFile('utf8')).trimEnd();
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('Invalid update controller token');
    return token;
  } finally { await handle.close(); }
}

function actor(token: string) {
  const part = token.split('.')[1];
  if (!part || part.length > 10_000) throw new Error('Missing verified staff identity');
  const identity = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { sub?: unknown; iss?: unknown };
  if (typeof identity.sub !== 'string' || typeof identity.iss !== 'string' || !identity.sub || identity.sub.length > 256 || identity.iss.length > 2048) throw new Error('Invalid staff identity');
  return `${identity.iss}#${identity.sub}`;
}

export function createUpdateController(updates: InstallationUpdates, core: string, shared: string, request: Fetch = fetch) {
  const config = loopback(core) + '/v1/operator/config';
  const key = Buffer.from(`Bearer ${shared}`);
  return async (input: Request) => {
    const path = new URL(input.url).pathname;
    if (path !== '/internal/updates' || !['GET','POST'].includes(input.method) || input.headers.has('origin')) return new Response(null, { status: 404, headers });
    const bearer = Buffer.from(input.headers.get('authorization') ?? '');
    const staff = input.headers.get('x-spitzli-staff-token');
    if (bearer.length !== key.length || !timingSafeEqual(bearer, key) || !staff || staff.length > 12_000) return new Response(null, { status: 403, headers });
    try {
      const verified = await request(config, { method: 'HEAD', headers: { authorization: `Bearer ${staff}` }, redirect: 'error', signal: AbortSignal.timeout(4500) });
      await verified.body?.cancel();
      if (!verified.ok) return new Response(null, { status: verified.status, headers });
      if (input.method === 'GET') return Response.json(await updates.snapshot(), { headers });
      const change = await input.json() as { current?: unknown; next?: unknown; approval?: unknown };
      if (typeof change.current !== 'string' || typeof change.next !== 'string' || !revision.test(change.current) || !revision.test(change.next) || typeof change.approval !== 'string' || !digest.test(change.approval)) return new Response(null, { status: 400, headers });
      await updates.apply(change.current, change.next, change.approval, actor(staff));
      return new Response(null, { status: 202, headers });
    } catch (error) {
      return new Response(null, { status: error instanceof UpdateConflict ? 412 : 503, headers });
    }
  };
}

export type OperatorUpdates = ReturnType<typeof updateControllerClient>;

export function updateControllerClient(origin: string, secretPath: string, fetcher: Fetch = fetch) {
  const endpoint = loopback(origin) + '/internal/updates';
  async function call(staff: string, change?: object) {
    return fetcher(endpoint, { method: change ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(12_000),
      headers: { authorization: `Bearer ${await tokenFile(secretPath)}`, 'x-spitzli-staff-token': staff, ...(change ? { 'content-type': 'application/json' } : {}) },
      ...(change ? { body: JSON.stringify(change) } : {}), });
  }
  return {
    async snapshot(staff: string) {
      const response = await call(staff);
      if (!response.ok) return response.status;
      return await response.json() as UpdateSnapshot;
    },
    async apply(staff: string, current: string, next: string, approval: string) {
      return (await call(staff, { current, next, approval })).status;
    },
  };
}

if (import.meta.main) {
  const [settings, token, core, port = '8098'] = Bun.argv.slice(2);
  if (!settings || !token || !core || !/^\d{1,5}$/.test(port)) throw new Error('usage: bun apps/operator/update-controller.ts SETTINGS TOKEN_FILE CONFIG_ORIGIN [PORT]');
  const fetcher = createUpdateController(installationUpdates(await readUpdateSettings(settings)), core, await tokenFile(token));
  Bun.serve({ hostname: '127.0.0.1', port: Number(port), maxRequestBodySize: 1024, fetch: fetcher });
}
