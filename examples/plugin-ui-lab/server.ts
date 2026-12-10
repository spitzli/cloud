import { join } from 'node:path';
import { startIlc } from './ilc-fixture';
import { backupDeclaration, projects, releases, type Backup } from './src/lib/lab';

const host = '127.0.0.1';
const port = Number(process.env.PLUGIN_UI_LAB_PORT ?? 41737);
const staticFile = (name: string) => Bun.file(join(import.meta.dir, name));
const assets = new Set(Array.from(new Bun.Glob('**/*.js').scanSync(join(import.meta.dir, 'artifacts'))));
const projectsById = new Map<string, Backup[]>([
  ['studio', [{ name: 'Studio · Tagesstand', createdAt: '2026-12-10T07:00:00Z' }]],
  ['shop', [{ name: 'Shop · Tagesstand', createdAt: '2026-12-10T07:00:00Z' }]],
]);

const consoleOrigin = 'http://' + host + ':' + port;
let ilc: Awaited<ReturnType<typeof startIlc>> | undefined;
const main = Bun.serve({
  hostname: host,
  port,
  fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    const [scope, resource, projectParam, version, ...extra] = pathname.slice(1).split('/');
    if (scope === 'api' && resource === 'ui' && !extra.length && request.method === 'GET') {
      const project = projects.find(project => project.id === projectParam && project.enabled);
      const release = releases.find(release => release === version);
      if (!project || !release) return missing();
      if (searchParams.get('renderer') === 'declarative') return Response.json(backupDeclaration(release));
      const pilet = { spec: 'esm', name: 'backup', version: release, config: { project: project.id } };
      return Response.json({
        module: '/releases/' + release + '/mount.js',
        federation: {
          name: 'backup_v' + release[0],
          entry: '/artifacts/federation/' + release + '/remoteEntry.js',
        },
        luigi: '/releases/' + release + '/luigi.js',
        piral: { ...pilet, link: '/releases/' + release + '/piral.js' },
        hybrid: { ...pilet, link: '/releases/' + release + '/hybrid.js' },
      });
    }
    if (scope === 'api' && resource === 'backups' && !version && !extra.length) {
      const records = projectsById.get(projectParam);
      const project = projects.find(project => project.id === projectParam);
      if (!records || !project) return missing();
      if (request.method === 'POST' && request.headers.get('origin') === consoleOrigin) {
        records.unshift({ name: project.name + ' · Backup ' + records.length, createdAt: new Date().toISOString() });
        return Response.json(records, { status: 201 });
      }
      return request.method === 'GET' ? Response.json(records) : missing();
    }
    if (scope === 'releases' && !version && !extra.length && request.method === 'GET') {
      const release = releases.find(release => release === resource);
      const definitions = {
        'mount.js': ['mount', 'backupMount', 'mount'],
        'piral.js': ['piral', 'setupPage', 'setup'],
        'hybrid.js': ['hybrid', 'setupPanel', 'setup'],
        'luigi.js': ['luigi', 'backupElement', 'default'],
      } as const;
      const name = Object.keys(definitions).find(name => name === projectParam) as keyof typeof definitions | undefined;
      if (!release || !name) return missing();
      const [asset, factory, exported] = definitions[name];
      const binding = exported === 'default' ? 'export default' : 'export const ' + exported + ' =';
      return new Response(`import { ${factory} } from "/artifacts/${asset}.js";\n${binding} ${factory}(${JSON.stringify(release)});\n`, {
        headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
      });
    }

    if (request.method !== 'GET') return missing();
    if (pathname.startsWith('/ilc/') || pathname.startsWith('/_ilc/')) {
      if (!ilc) return missing();
      return fetch(new URL(pathname + new URL(request.url).search, ilc.origin), {
        headers: { host: new URL(consoleOrigin).host },
      }).then(response => new Response(response.body, {
        status: response.status,
        headers: [...response.headers].filter(([key]) => key !== 'content-encoding' && key !== 'content-length'),
      }));
    }
    if (scope === 'ilc-js' && /^(controls|backup|no-backup)\.js$/.test(resource) && !projectParam) {
      const script = '/artifacts/ilc-' + resource;
      return new Response(`System.register([], function (publish) { return { execute() { for (const hook of ['bootstrap', 'mount', 'unmount']) publish(hook, (...args) => import(${JSON.stringify(script)}).then(module => module[hook](...args))); } }; });`, {
        headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
      });
    }
    if (pathname === '/piral') {
      return new Response(document('Piral · Spitzli Plugin-Labor', '/artifacts/piral-shell.js', 'app'), {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    const asset = artifact(pathname);
    if (asset) return new Response(asset);
    if (pathname === '/') return new Response(staticFile('dist/index.html'));
    if (pathname === '/lab.css') return new Response(staticFile('static/lab.css'));
    if (!/^\/_app\/[\w./-]+$/.test(pathname) || pathname.split('/').includes('..')) return missing();
    const kit = staticFile('dist' + pathname);
    return kit.exists().then(exists => exists ? new Response(kit) : missing());
  },
});
if (process.env.PLUGIN_UI_LAB_WITH_ILC !== '0') {
  try {
    ilc = await startIlc(port, projectsById);
  } catch (error) {
    main.stop();
    throw error;
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      ilc?.stop();
      process.exit(0);
    });
  }
}
console.log('Spitzli Plugin-Labor: ' + main.url.href);

function artifact(path: string) {
  const name = path.startsWith('/artifacts/') && path.slice('/artifacts/'.length);
  return name && assets.has(name) ? staticFile('artifacts/' + name) : undefined;
}

function missing() {
  return new Response('Nicht gefunden', { status: 404 });
}

function document(title: string, entry: string, root: string) {
  return `<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><link rel="stylesheet" href="/lab.css"></head>
<body><div id="${root}"></div><script type="module" src="${entry}"></script></body>
</html>`;
}
