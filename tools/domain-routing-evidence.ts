import assert from 'node:assert/strict';
import { connect, type IncomingHttpHeaders } from 'node:http2';
import { resolve } from 'node:path';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { asRecord } from '../tests/client';
import { localDns } from './demo-ui';

const host = 'routing-smoke.spitzli.test';
const traefik = 'rancher/mirrored-library-traefik@sha256:f86a2cab1b5c649070c49f883c743dd32d8485a56e3368c5f93b9e91f1e91259';

type Settings = Record<string, string>;
type Child = { kill(signal?: 'SIGTERM'): void; exited: Promise<number> };
type Context = {
  dir: string;
  namespace: string;
  neighborNamespace: string;
  observerNamespace: string;
  instance: string;
  kube: string[];
  run(this: void, cmd: string[], extra?: Settings, quiet?: boolean): string;
  apply(this: void, objects: unknown[]): void;
  launch(this: void, cmd: string[], extra: Settings): Promise<Child>;
  port(this: void): Promise<number>;
  until(this: void, label: string, check: () => boolean | Promise<boolean>): Promise<void>;
  remoteProbe?: { port: number; token: string };
};

type Request = (path: string, method?: string, body?: unknown, key?: string,
  generation?: number, other?: boolean) => Promise<Response>;

async function replayPublish(port: number, token: string, assignment: string, project: string, app: string) {
  const writer = new BinaryWriter();
  for (const [field, value] of [[1,assignment],[2,project],[3,app],[4,host],
    [8,'8'.repeat(32)]] as const) {
    writer.tag(field, WireType.LengthDelimited).string(value);
  }
  const message = writer.tag(5, WireType.Varint).uint32(1).tag(6, WireType.Varint).bool(true).finish();
  const frame = Buffer.alloc(5 + message.length);
  frame.writeUInt32BE(message.length, 1);
  frame.set(message, 5);
  const client = connect(`http://127.0.0.1:${port}`);
  try {
    return await new Promise<string | undefined>((resolveStatus, reject) => {
      let status: string | undefined;
      client.once('error', reject);
      const request = client.request({
        ':method': 'POST',
        ':path': '/spitzli.provider.hosting.v1.DomainRoutes/ReconcileDomainRoute',
        authorization: `Bearer ${token}`,
        'content-type': 'application/grpc+proto',
        te: 'trailers',
      });
      request.once('response', (headers: IncomingHttpHeaders) => { status = headers['grpc-status']?.toString(); });
      request.once('trailers', (headers: IncomingHttpHeaders) => { status = headers['grpc-status']?.toString(); });
      request.once('error', reject);
      request.once('end', () => resolveStatus(status));
      request.setTimeout(8000, () => request.destroy(new Error('Delayed publish probe timed out')));
      request.resume();
      request.end(frame);
    });
  } finally { client.destroy(); }
}

export async function startDomainRoutingEvidence(ctx: Context) {
  const { dir, namespace, neighborNamespace, observerNamespace, instance, kube, run, apply, launch, port, until } = ctx;
  const role = observerNamespace;
  const subject = { kind: 'ServiceAccount', name: 'edge', namespace: observerNamespace };
  const policy = { apiGroups: ['networking.k8s.io'], resources: ['ingresses'], verbs: ['get','list','watch'] };
  const tlsCert = resolve(dir, 'routing-tls.crt');
  const tlsKey = resolve(dir, 'routing-tls.key');
  run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`,
    '-out', tlsCert, '-keyout', tlsKey], {}, true);
  const base64 = async (path: string) => Buffer.from(await Bun.file(path).arrayBuffer()).toString('base64');
  const providerSubject = { kind: 'ServiceAccount', name: instance, namespace };
  const dns = await localDns();
  const cleanUp = () => {
    dns.stop();
    run([...kube, 'delete', 'clusterrolebinding', role, '--ignore-not-found'], {}, true);
    run([...kube, 'delete', 'clusterrole', role, '--ignore-not-found'], {}, true);
    run([...kube, 'delete', 'ingressclass', role, '--ignore-not-found'], {}, true);
  };
  try {
    run(['minikube', 'image', 'load', '--profile', 'spitzli-dev', traefik]);
    apply([
      { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'edge', namespace: observerNamespace } },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: role },
        rules: [{ apiGroups: ['networking.k8s.io'], resources: ['ingressclasses'], verbs: ['get','list','watch'] },
          { apiGroups: [''], resources: ['nodes'], verbs: ['get','list','watch'] }] },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: role },
        subjects: [subject], roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: role } },
      { apiVersion: 'networking.k8s.io/v1', kind: 'IngressClass', metadata: { name: role },
        spec: { controller: 'traefik.io/ingress-controller' } },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'observe-routes', namespace: observerNamespace },
        rules: [{ apiGroups: [''], resources: ['configmaps'], verbs: ['get'] }] },
      { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: 'observe-routes', namespace: observerNamespace },
        subjects: [providerSubject], roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'observe-routes' } },
      { apiVersion: 'v1', kind: 'Service', metadata: { name: 'edge', namespace: observerNamespace },
        spec: { selector: { app: 'edge' }, ports: [{ name: 'https', port: 443, targetPort: 8443 },
          { name: 'api', port: 8080, targetPort: 8080 }] } },
      { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'edge', namespace: observerNamespace },
        spec: { replicas: 1, selector: { matchLabels: { app: 'edge' } }, template: {
          metadata: { labels: { app: 'edge' } },
          spec: { serviceAccountName: 'edge', securityContext: { runAsNonRoot: true, runAsUser: 65532,
            seccompProfile: { type: 'RuntimeDefault' } },
          containers: [{ name: 'traefik', image: traefik,
            args: ['--api.insecure=true','--entrypoints.websecure.address=:8443','--entrypoints.websecure.http.tls=true',
              '--providers.kubernetesingress=true', `--providers.kubernetesingress.ingressclass=${role}`,
              `--providers.kubernetesingress.namespaces=${namespace},${neighborNamespace}`],
            ports: [{ containerPort: 8443 }, { containerPort: 8080 }],
            securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } } }],
          },
        } } },
    ]);
    for (const ns of [namespace, neighborNamespace]) {
      apply([
        { apiVersion: 'v1', kind: 'Secret', type: 'kubernetes.io/tls', metadata: { name: 'routing-smoke-tls', namespace: ns },
          data: { 'tls.crt': await base64(tlsCert), 'tls.key': await base64(tlsKey) } },
        { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'edge-watch', namespace: ns },
          rules: [policy, { apiGroups: [''], resources: ['services','secrets','endpoints'], verbs: ['get','list','watch'] },
            { apiGroups: ['discovery.k8s.io'], resources: ['endpointslices'], verbs: ['get','list','watch'] }] },
        { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: 'edge-watch', namespace: ns },
          subjects: [subject], roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'edge-watch' } },
        { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'edge-write', namespace: ns },
          rules: [{ apiGroups: ['networking.k8s.io'], resources: ['ingresses'], verbs: ['get','create','update','delete'] },
            { apiGroups: [''], resources: ['configmaps'], verbs: ['get','create'] }] },
        { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: 'edge-write', namespace: ns },
          subjects: [providerSubject], roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'edge-write' } },
        { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'edge-to-app', namespace: ns },
          spec: { podSelector: { matchLabels: { 'spitzli.cloud/private-http': 'true' } }, policyTypes: ['Ingress'],
            ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': observerNamespace } } }],
              ports: [{ protocol: 'TCP', port: 8080 }] }] } },
      ]);
    }
    run([...kube,'-n',observerNamespace,'rollout','status','deployment/edge','--timeout=60s']);
    const [https, observer] = await Promise.all([port(), port()]);
    await launch([...kube,'-n',observerNamespace,'port-forward','service/edge',
      `${https}:443`,`${observer}:8080`,'--address=127.0.0.1'],{});
    const routers = async () => {
      const response = await fetch(`http://127.0.0.1:${observer}/api/http/routers`);
      assert.equal(response.status, 200);
      const body: unknown = await response.json();
      assert(Array.isArray(body));
      return body.map(asRecord);
    };
    await until('private Traefik API', async () => Array.isArray(await routers()));
    return {
      dns: dns.address,
      provider: { ingress_class: role, entrypoint: 'websecure', observer_namespace: observerNamespace,
        tls_secrets: { [host]: 'routing-smoke-tls' } },
      cleanUp,
      async exercise(api: Request, first: { path: string; project: string; app: string },
        second: { path: string; project: string; app: string },
        startWorker: () => Promise<Child>) {
        const forHost = (entries: Record<string, unknown>[]) => entries.filter(entry =>
          typeof entry.rule === 'string' && (entry.rule.includes(`Host(\`${host}\`)`)
            || entry.rule.includes(`Host("${host}")`)));
        const path = (target: typeof first) => `${target.path}/domains`;
        const claim = async (target: typeof first, other: boolean) => {
          const response = await api(path(target), 'POST', { kind: 'custom', hostname: host }, undefined, undefined, other);
          assert.equal(response.status, 200, await response.clone().text());
          const domain = asRecord(await response.json());
          const challenge = asRecord(domain.challenge);
          assert(typeof domain.id === 'string' && typeof challenge.name === 'string' && typeof challenge.value === 'string');
          return { id: domain.id, challenge: challenge.name, token: challenge.value };
        };
        const a = await claim(first, false);
        const b = await claim(second, true);
        dns.records.set(a.challenge,a.token);
        assert.equal((await api(`${path(first)}/${a.id}/verify`,'POST')).status,200);
        const worker = await startWorker();
        const get = (ns: string, resource: string, name: string) =>
          run([...kube,'-n',ns,'get',resource,name,'--ignore-not-found','-o','json'],{},true);
        const domainStatus = async (target: typeof first, id: string, other = false) => {
          const response = await api(path(target),'GET',undefined,undefined,undefined,other);
          const rows = asRecord(await response.json()).items;
          assert(Array.isArray(rows));
          return rows.map(asRecord).find(item => item.id === id)?.status;
        };
        const probeHttps = (certificate: string) =>
          Bun.spawnSync(['curl','--silent','--show-error','--fail','--max-time','2','--cacert',certificate,
            '--noproxy','*','--resolve',`${host}:${https}:127.0.0.1`,`https://${host}:${https}/ready`]);
        const proveActive = async (ns: string, target: typeof first, id: string) => {
          const name = `spitzli-route-${id}`;
          let lastObservation: unknown;
          try {
            await until(`Traefik backend ${target.app}`, async () => {
              const all = await routers();
              lastObservation = all.map(({ name, rule, service, status }) => ({ name, rule, service, status }));
              const snapshot = forHost(all);
              if (snapshot.length !== 1 || snapshot[0]?.status !== 'enabled'
                || snapshot[0]?.service !== `${ns}-spitzli-${target.app}-80`) return false;
              const probe = probeHttps(tlsCert);
              if (probe.exitCode !== 0) lastObservation = probe.stderr.toString();
              return probe.exitCode === 0;
            });
          } catch (error) {
            throw new Error(`Traefik did not confirm ${target.app}: ${JSON.stringify(lastObservation)}`, { cause: error });
          }
          const ingress = asRecord(JSON.parse(get(ns,'ingress',name)));
          const metadata = asRecord(ingress.metadata);
          assert(typeof metadata.uid === 'string' && typeof metadata.resourceVersion === 'string');
          apply([{ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace: observerNamespace },
            data: { state: 'active', assignment: id, hostname: host, namespace: ns,
              uid: metadata.uid, resourceVersion: metadata.resourceVersion,
              observedAt: String(Math.floor(Date.now()/1000)) } }]);
        };
        assert.equal(await domainStatus(first,a.id),'routing_pending');
        await proveActive(namespace,first,a.id);
        await until('active first domain',async()=> await domainStatus(first,a.id)==='active');
        const renewedCert = resolve(dir, 'routing-renewed.crt');
        const renewedKey = resolve(dir, 'routing-renewed.key');
        run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','2',
          '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`,
          '-out', renewedCert, '-keyout', renewedKey], {}, true);
        apply([{ apiVersion:'v1', kind:'Secret', type:'kubernetes.io/tls',
          metadata:{ name:'routing-smoke-tls', namespace },
          data:{ 'tls.crt':await base64(renewedCert), 'tls.key':await base64(renewedKey) } }]);
        await until('Traefik serves the renewed TLS secret', () => probeHttps(renewedCert).exitCode === 0);
        assert.equal(probeHttps(tlsCert).exitCode, 60);
        assert.equal(await domainStatus(first,a.id),'active');
        worker.kill('SIGTERM');
        assert.equal(await worker.exited,0);
        const restarted = await startWorker();
        const removal = await api(`${path(first)}/${a.id}`,'DELETE');
        assert.equal(removal.status,204);
        await until('old ingress and router removed', async () =>
          !get(namespace,'ingress',`spitzli-route-${a.id}`) && forHost(await routers()).length===0);
        dns.records.set(b.challenge,b.token);
        assert.equal((await api(`${path(second)}/${b.id}/verify`,'POST',undefined,undefined,undefined,true)).status,409);
        const fence = asRecord(JSON.parse(get(namespace,'configmap',`spitzli-route-${a.id}`)));
        const retiredUid = asRecord(fence.metadata).uid;
        assert(typeof retiredUid === 'string');
        apply([{ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: `spitzli-route-${a.id}`, namespace: observerNamespace },
          data: { state: 'retired', assignment: a.id, hostname: host, namespace, uid: retiredUid } }]);
        await until('retirement released hostname', async () => await domainStatus(first,a.id)===undefined);
        assert.equal((await api(`${path(second)}/${b.id}/verify`,'POST',undefined,undefined,undefined,true)).status,200);
        await proveActive(neighborNamespace,second,b.id);
        await until('active second domain',async()=>await domainStatus(second,b.id,true)==='active');
        if (ctx.remoteProbe) {
          const { port, token } = ctx.remoteProbe;
          assert.equal(await replayPublish(port,token,a.id,first.project,first.app),'3');
        }
        assert.equal(forHost(await routers()).length,1);
        assert.equal(get(namespace,'ingress',`spitzli-route-${a.id}`),'');
        restarted.kill('SIGTERM');
        assert.equal(await restarted.exited,0);
      },
    };
  } catch (error) {
    cleanUp();
    throw error;
  }
}
