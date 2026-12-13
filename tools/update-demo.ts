import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createUpdateController } from '../apps/operator/update-controller';
import { installationUpdates, releaseTarget, UpdateConflict } from '../apps/operator/updates';

const previous = '1'.repeat(40), candidate = '2'.repeat(40);
const spec = { repo: 'https://git.example.test/spitzli/deployment.git', paths: ['installations/demo'], targets: [{ name: 'demo' }] };
const data = (id: string, title: string, kind: string, version: string) => ({
  id, title, kind, version, digest: createHash('sha256').update(`${id}:${version}`).digest('hex'),
});
const components = [
  data('core', 'Spitzli Core', 'core', '0.1.0'), data('console', 'Console UI', 'ui', '0.2.0'),
  data('project-status', 'Project Status', 'plugin', '0.1.1'), data('mail-relay', 'SMTP-Eingang', 'service', '0.1.0'),
];

export async function startUpdateDemo(dir: string, test: boolean) {
  const keys = generateKeyPairSync('ed25519');
  const publicKeyFile = resolve(dir,'updates-public.pem');
  const catalogFile = resolve(dir, 'updates-catalog.json');
  const tokenFile = resolve(dir, 'updates-fleet.token');
  const token = randomBytes(32).toString('hex');
  writeFileSync(publicKeyFile, keys.publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const target = { uid: 'demo-gitrepo', namespace: 'fleet-demo', name: 'cloud', tokenFile, expectedSpec: spec };
  const payload = Buffer.from(JSON.stringify({ schemaVersion: 1, installation: 'demo', target: releaseTarget({origin:'http://127.0.0.1', ...target}), expiresAt: new Date(Date.now()+86_400_000).toISOString(), releases: [
    { revision: previous, sequence: 1, from: [], components },
    { revision: candidate, sequence: 2, from: [previous], components: [
      data('core','Spitzli Core','core','0.2.0'), data('console','Console UI','ui','0.3.0'),
      data('project-status','Project Status','plugin','0.2.0'), components[3],
    ] },
  ] }));
  const envelope = { payload: payload.toString('base64url'), signature: sign(null, payload, keys.privateKey).toString('base64url') };
  writeFileSync(catalogFile, JSON.stringify(envelope));
  let desired = previous, current = previous, generation = 1, pendingUntil = 0;
  function resource() {
    if (pendingUntil && pendingUntil <= Date.now()) { current = desired; pendingUntil = 0; }
    const synced = current === desired;
    return {
      metadata: { name: target.name, namespace: target.namespace, uid: target.uid, resourceVersion: String(generation), generation },
      spec: { ...spec, revision: desired },
      status: { commit: current, observedGeneration: synced ? generation : generation - 1,
        readyClusters: synced ? 1 : 0, desiredReadyClusters: 1, gitJobStatus: synced ? 'Current' : 'InProgress',
        conditions: [{ type: 'Ready', status: synced ? 'True' : 'False' }], display: { readyBundleDeployments: synced ? '2/2' : '0/2' } },
    };
  }
  const fixture = Bun.serve({ hostname: '127.0.0.1', port: 0, maxRequestBodySize: 2048,
    async fetch(request) {
      if (request.headers.get('authorization') !== `Bearer ${token}` ||
        new URL(request.url).pathname !== '/apis/fleet.cattle.io/v1alpha1/namespaces/fleet-demo/gitrepos/cloud') return new Response(null, { status: 403 });
      if (request.method === 'GET') return Response.json(resource());
      if (request.method !== 'PATCH' || request.headers.get('content-type') !== 'application/json-patch+json') return new Response(null, { status: 405 });
      const patch = await request.json() as { op: string; path: string; value: string }[];
      if (patch.length !== 3 || patch[0]?.op !== 'test' || patch[0].path !== '/metadata/resourceVersion' || patch[0].value !== String(generation) ||
          patch[1]?.op !== 'test' || patch[1].path !== '/spec/revision' || patch[1].value !== desired ||
          patch[2]?.op !== 'replace' || patch[2].path !== '/spec/revision' || patch[2].value !== candidate) return new Response(null, { status: 422 });
      desired = patch[2].value;
      generation++;
      pendingUntil = Date.now()+1100;
      return Response.json(resource());
    },
  });
  const updates = installationUpdates({ installation: 'demo', catalog: { file: catalogFile, publicKeyFile },
    fleet: { origin: fixture.url.origin, ...target } }, fetch, true);
  try {
    if (test) {
      writeFileSync(catalogFile, JSON.stringify({ ...envelope, signature: Buffer.alloc(64).toString('base64url') }));
      if (await updates.snapshot().then(() => true, () => false)) throw new Error('Unsigned release was accepted');
      writeFileSync(catalogFile, JSON.stringify(envelope));
      const staff = `fixture.${Buffer.from(JSON.stringify({iss:'https://auth.example.test',sub:'demo-operator'})).toString('base64url')}.fixture`;
      const controller = createUpdateController(updates, 'http://127.0.0.1:8090', token, (_url, init) =>
        Promise.resolve(new Response(null, { status: new Headers(init?.headers).get('authorization') === `Bearer ${staff}` ? 200 : 403 })));
      const change = (authorization: string, staffToken: string) => new Request('http://127.0.0.1/internal/updates', {
        method:'POST', headers: { authorization: `Bearer ${authorization}`, 'x-spitzli-staff-token': staffToken },
        body: JSON.stringify({ current: previous, next: candidate }),
      });
      if ((await controller(change('invalid',staff))).status !== 403 ||
          (await controller(change(token,'invalid'))).status !== 403) throw new Error('Unapproved operator update was accepted');
      try { await updates.apply(candidate, previous, '0'.repeat(64), 'demo-operator'); throw new Error('Retrograde update was accepted'); }
      catch (error) { if (!(error instanceof UpdateConflict)) throw error; }
    }
    return { updates, stop: () => fixture.stop(true) };
  } catch (error) { await fixture.stop(true); throw error; }
}
