import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { Fetch } from '../console/auth.js';

const revision = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;
const slug = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const componentId = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const limit = 512 * 1024;

export type UpdateSettings = {
  installation: string;
  catalog: { publicKeyFile: string; file?: string; url?: string };
  fleet: {
    origin: string; namespace: string; name: string; uid: string; tokenFile: string; caFile?: string;
    expectedSpec: Record<string, unknown>;
  };
};

type Component = { id: string; title: string; version: string; digest: string; kind: 'core' | 'ui' | 'plugin' | 'service' };
type Release = { revision: string; sequence: number; from: string[]; components: Component[] };
type Catalog = { expiresAt: string; target: ReleaseTarget; releases: Release[] };
type ReleaseTarget = { namespace: string; name: string; uid: string; specSha256: string };
type Change = { id: string; title: string; kind: Component['kind']; installed: string | null; available: string };
export type UpdateSnapshot = {
  phase: 'ready' | 'rolling' | 'blocked';
  installed: string | null;
  desired: string;
  components: Component[];
  candidates: { revision: string; approval: string; changes: Change[] }[];
};

export class UpdateConflict extends Error {}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid update metadata');
  return value as Record<string, unknown>;
}

function string(value: unknown, pattern: RegExp, max = 256): string {
  if (typeof value !== 'string' || value.length > max || !pattern.test(value)) throw new Error('Invalid update metadata');
  return value;
}

function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new Error('Invalid update metadata');
  return value;
}

function unique<T>(values: T[]): T[] {
  if (new Set(values).size !== values.length) throw new Error('Duplicate update metadata');
  return values;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const fields = object(value);
    return '{' + Object.keys(fields).sort().map(key => JSON.stringify(key) + ':' + canonical(fields[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function hash(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

async function file(path: string, maximum: number, secret = false): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maximum || (secret && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) {
      throw new Error('Invalid update input file');
    }
    const bytes = Buffer.alloc(maximum + 1);
    let read = 0;
    while (read < bytes.length) {
      const chunk = await handle.read(bytes, read, bytes.length - read, read);
      if (!chunk.bytesRead) break;
      read += chunk.bytesRead;
    }
    if (read > maximum) throw new Error('Update input too large');
    return bytes.subarray(0, read);
  } finally { await handle.close(); }
}

async function json(response: Response, max = limit): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Update service unavailable');
  }
  const reader = response.body.getReader();
  const parts: Buffer[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > max) throw new Error('Update response too large');
      parts.push(Buffer.from(next.value));
    }
    const body: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
    return body;
  } finally { await reader.cancel(); }
}

export function releaseTarget(fleet: UpdateSettings['fleet']): ReleaseTarget {
  return { namespace: fleet.namespace, name: fleet.name, uid: fleet.uid, specSha256: hash(fleet.expectedSpec) };
}

function parseCatalog(value: unknown, installation: string): Catalog {
  const catalog = object(value);
  if (catalog.schemaVersion !== 1 || catalog.installation !== installation) throw new Error('Update catalog does not belong to this installation');
  const declared = object(catalog.target);
  const target = { namespace: string(declared.namespace, slug, 64), name: string(declared.name, slug, 64),
    uid: string(declared.uid, slug, 64), specSha256: string(declared.specSha256, digest, 64) };
  const expiresAt = string(catalog.expiresAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/, 24);
  const expires = Date.parse(expiresAt);
  if (!Number.isFinite(expires) || expires <= Date.now() || expires > Date.now() + 31 * 86400_000) throw new Error('Update catalog is expired or has an invalid validity window');
  const releases = array(catalog.releases, 128).map(entry => {
    const row = object(entry);
    const sequence = row.sequence;
    if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) throw new Error('Invalid release sequence');
    const from = unique(array(row.from, 32).map(item => string(item, revision, 40)));
    const components: Component[] = array(row.components, 128).map(value => {
      const item = object(value);
      const kind = item.kind;
      if (kind !== 'core' && kind !== 'ui' && kind !== 'plugin' && kind !== 'service') throw new Error('Invalid component kind');
      return { id: string(item.id, componentId, 80), title: string(item.title, /^[^\p{Cc}]+$/u, 100),
        kind, version: string(item.version, version, 72), digest: string(item.digest, digest, 64) };
    });
    if (components.length === 0) throw new Error('Release inventory is empty');
    unique(components.map(item => item.id));
    return { revision: string(row.revision, revision, 40), sequence, from, components };
  });
  unique(releases.map(item => item.revision));
  unique(releases.map(item => item.sequence));
  for (const release of releases) for (const previous of release.from) {
    const old = releases.find(candidate => candidate.revision === previous);
    if (!old || old.sequence >= release.sequence || old.components.some(component => !release.components.some(item => item.id === component.id))) {
      throw new Error('Invalid release transition');
    }
  }
  return { expiresAt, target, releases };
}

function fleetReady(status: Record<string, unknown>) {
  const conditions = array(status.conditions ?? [], 32).map(object);
  const bundles = object(status.display ?? {}).readyBundleDeployments;
  if (typeof bundles !== 'string') return false;
  const totals = /^(\d+)\/(\d+)$/.exec(bundles);
  return !!totals?.[1] && totals[1] !== '0' && totals[1] === totals[2] &&
    conditions.some(condition => condition.type === 'Ready' && condition.status === 'True') &&
    !conditions.some(condition => condition.status === 'True' && typeof condition.type === 'string' && ['Stalled', 'Modified', 'OutOfSync'].includes(condition.type));
}

export async function signUpdateCatalog(inputFile: string, privateKeyFile: string) {
  const bytes = await file(inputFile, 320 * 1024);
  const data: unknown = JSON.parse(bytes.toString('utf8'));
  parseCatalog(data, string(object(data).installation, slug, 64));
  const key = createPrivateKey(await file(privateKeyFile, 4096, true));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 release key');
  return { payload: bytes.toString('base64url'), signature: sign(null, bytes, key).toString('base64url') };
}

export async function readUpdateSettings(path: string): Promise<UpdateSettings> {
  const body: unknown = JSON.parse((await file(path, 64 * 1024)).toString('utf8'));
  const root = object(body), catalog = object(root.catalog), fleet = object(root.fleet);
  const relative = (value: unknown) => resolve(dirname(path), string(value, /^[^\p{Cc}]+$/u, 4096));
  return {
    installation: string(root.installation, slug, 64),
    catalog: { publicKeyFile: relative(catalog.publicKeyFile),
      ...(catalog.file === undefined ? {} : { file: relative(catalog.file) }),
      ...(catalog.url === undefined ? {} : { url: string(catalog.url, /^https:\/\//, 4096) }) },
    fleet: { origin: string(fleet.origin, /^https:\/\//, 4096), namespace: string(fleet.namespace, slug, 64),
      name: string(fleet.name, slug, 64), uid: string(fleet.uid, slug, 64), tokenFile: relative(fleet.tokenFile),
      ...(fleet.caFile === undefined ? {} : { caFile: relative(fleet.caFile) }), expectedSpec: object(fleet.expectedSpec) },
  };
}

export function installationUpdates(settings: UpdateSettings, request: Fetch = fetch, fixture = false) {
  const { fleet } = settings;
  const origin = new URL(fleet.origin);
  if ((origin.protocol !== 'https:' && !(fixture && origin.hostname === '127.0.0.1')) || origin.href !== origin.origin + '/' ||
      !slug.test(fleet.namespace) || !slug.test(fleet.name) || !slug.test(fleet.uid) || !slug.test(settings.installation) ||
      'revision' in fleet.expectedSpec || typeof fleet.expectedSpec.repo !== 'string' ||
      Number(!!settings.catalog.file) + Number(!!settings.catalog.url) !== 1) throw new Error('Invalid installation update settings');
  const repo = new URL(fleet.expectedSpec.repo);
  if (repo.protocol !== 'https:' || repo.username || repo.password || repo.search || repo.hash) throw new Error('Invalid approved GitOps repository');
  const expected = hash(fleet.expectedSpec);
  const endpoint = new URL(`/apis/fleet.cattle.io/v1alpha1/namespaces/${fleet.namespace}/gitrepos/${fleet.name}`, origin).href;

  async function catalog(): Promise<Catalog> {
    const uri = settings.catalog.url ? new URL(settings.catalog.url) : null;
    if (uri && (uri.protocol !== 'https:' || uri.username || uri.password || uri.hash)) throw new Error('Invalid catalog origin');
    const raw: unknown = uri ? await json(await request(uri.href, { redirect: 'error', signal: AbortSignal.timeout(4500) }))
      : JSON.parse((await file(settings.catalog.file!, limit)).toString('utf8'));
    const signed = object(raw);
    const payload = Buffer.from(string(signed.payload, /^[A-Za-z0-9_-]+$/, limit), 'base64url');
    const signature = Buffer.from(string(signed.signature, /^[A-Za-z0-9_-]{86}$/, 86), 'base64url');
    const key = createPublicKey(await file(settings.catalog.publicKeyFile, 4096));
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, payload, key, signature)) throw new Error('Update signature is invalid');
    const data: unknown = JSON.parse(payload.toString('utf8'));
    const trusted = parseCatalog(data, settings.installation);
    if (canonical(trusted.target) !== canonical(releaseTarget(fleet))) throw new Error('Catalog target mismatch');
    return trusted;
  }

  async function call(patch?: unknown): Promise<Response> {
    const token = (await file(fleet.tokenFile, 4096, true)).toString('ascii').trimEnd();
    if (!/^[\x21-\x7e]{16,4096}$/.test(token)) throw new Error('Invalid Fleet credential');
    const init: RequestInit & { tls?: { ca: string } } = {
      method: patch ? 'PATCH' : 'GET', redirect: 'error', signal: AbortSignal.timeout(4500),
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(patch ? { 'content-type': 'application/json-patch+json' } : {}) },
      ...(patch ? { body: JSON.stringify(patch) } : {}),
      ...(fleet.caFile ? { tls: { ca: (await file(fleet.caFile, 48 * 1024)).toString('utf8') } } : {}),
    };
    return request(endpoint, init);
  }

  async function state() {
    const value = object(await json(await call()));
    const meta = object(value.metadata), spec = object(value.spec), status = object(value.status ?? {});
    if (meta.name !== fleet.name || meta.namespace !== fleet.namespace || meta.uid !== fleet.uid || meta.deletionTimestamp) throw new Error('Unexpected rollout target');
    const { revision: target, ...rest } = spec;
    if (hash(rest) !== expected || spec.paused === true) throw new Error('GitOps configuration drift detected');
    const desired = string(target, revision, 40);
    const resourceVersion = string(meta.resourceVersion, /^[\x21-\x7e]+$/, 128);
    const commit = typeof status.commit === 'string' && revision.test(status.commit) ? status.commit : null;
    const ready = commit === desired && typeof meta.generation === 'number' && meta.generation > 0 && meta.generation === status.observedGeneration &&
      typeof status.desiredReadyClusters === 'number' && status.desiredReadyClusters > 0 && status.readyClusters === status.desiredReadyClusters &&
      status.gitJobStatus === 'Current' && fleetReady(status);
    const blocked = status.observedGeneration === meta.generation && (status.gitJobStatus === 'Failed' ||
      array(status.conditions ?? [], 32).map(object).some(condition => condition.status === 'True' &&
        typeof condition.type === 'string' && ['Stalled', 'Modified', 'OutOfSync'].includes(condition.type)));
    return { resourceVersion, desired, commit, ready, blocked };
  }

  async function evaluation() {
    const [trusted, deployment] = await Promise.all([catalog(), state()]);
    const installed = trusted.releases.find(item => item.revision === deployment.commit);
    const stable = deployment.ready && !!installed;
    const candidates = stable ? trusted.releases.filter(item => item.from.includes(installed.revision)).sort((a,b) => b.sequence - a.sequence).map(item => ({
      revision: item.revision,
      approval: hash({ target: trusted.target, from: installed.revision, release: item }),
      changes: item.components.flatMap(component => {
        const previous = installed.components.find(candidate => candidate.id === component.id);
        return previous?.digest === component.digest && previous.version === component.version ? [] : [{
          id: component.id, title: component.title, kind: component.kind, installed: previous?.version ?? null, available: component.version,
        }];
      }),
    })).filter(item => item.changes.length) : [];
    const snapshot: UpdateSnapshot = { phase: stable ? 'ready' : deployment.ready || deployment.blocked ? 'blocked' : 'rolling',
      installed: deployment.ready ? deployment.commit : null, desired: deployment.desired,
      components: stable ? installed.components : [], candidates };
    return { snapshot, deployment };
  }

  return {
    async snapshot() { return (await evaluation()).snapshot; },
    async apply(current: string, next: string, approval: string, actor: string) {
      const { snapshot, deployment } = await evaluation();
      if (snapshot.phase !== 'ready' || snapshot.installed !== current || !snapshot.candidates.some(item => item.revision === next && item.approval === approval)) throw new UpdateConflict();
      const response = await call([
        { op: 'test', path: '/metadata/resourceVersion', value: deployment.resourceVersion },
        { op: 'test', path: '/spec/revision', value: current },
        { op: 'replace', path: '/spec/revision', value: next },
      ]);
      await response.body?.cancel();
      if (response.status === 409 || response.status === 422) throw new UpdateConflict();
      if (!response.ok) throw new Error('Fleet update request failed');
      console.info(JSON.stringify({ event: 'operator.update_requested', request_id: crypto.randomUUID(), installation: settings.installation, actor, approval, from: current, to: next }));
    },
  };
}

export type InstallationUpdates = ReturnType<typeof installationUpdates>;
