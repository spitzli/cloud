import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupDeclaration, link, modes, projects, releases, type Backup } from './src/lib/lab';

const image = 'namecheap/ilc:3.0.0@sha256:b8bce9b2fe26292f909fbad60c6fa92ba068b2282ebe530c67ceb1e9e2132c8f';
const slot = (appName: string, props: object = {}) => ({ appName, props, kind: null });
const route = (path: string, slots: object, routeId: number) => ({
  route: path, routeId, slots, meta: {}, next: false, template: 'lab',
});

export async function startIlc(port: number, backups: ReadonlyMap<string, Backup[]>) {
  const consoleOrigin = 'http://127.0.0.1:' + port;
  const registryDir = mkdtempSync(join(tmpdir(), 'spitzli-ilc-registry-'));
  const registryOrigin = 'http://127.0.0.1:41200';
  const registry = Bun.serve({
    unix: join(registryDir, 'registry.sock'),
    fetch(request) {
      const url = new URL(request.url);
      if (request.method !== 'GET') return new Response(null, { status: 405 });
      if (url.pathname === '/api/v1/config') {
        return Response.json({
          apps: {
            '@portal/controls': app('controls', 'essential'),
            '@portal/backup': app('backup', 'primary'),
            '@portal/no-backup': app('no-backup', 'primary'),
          },
          templates: ['lab', '500'],
          routes: projects.flatMap((project, index) => releases.map((release, revision) =>
            route('/ilc/' + project.id + '/' + release, {
              controls: slot('@portal/controls'),
              backup: slot(project.enabled ? '@portal/backup' : '@portal/no-backup', {
                project: project.id, release,
              }),
            }, index * releases.length + revision + 1))),
          specialRoutes: [{
            ...route('*', { controls: slot('@portal/controls'), backup: slot('@portal/no-backup') }, 99),
            specialRole: '404',
          }],
          settings: {
            trailingSlash: 'doNothing',
            globalSpinner: { enabled: false },
            i18n: {
              enabled: false,
              default: { locale: 'de-DE', currency: 'EUR' },
              supported: { locale: ['de-DE'], currency: ['EUR'] },
              routingStrategy: 'prefix_except_default',
            },
            onPropsUpdate: 'remount',
          },
          sharedLibs: {},
        });
      }
      if (url.pathname === '/api/v1/router_domains') return Response.json([]);
      if (url.pathname === '/api/v1/template/lab/rendered') {
        return Response.json({ content: template(), styleRefs: [] });
      }
      if (url.pathname === '/api/v1/template/500/rendered') {
        return Response.json({ content: '<!doctype html><html lang="de"><head><title>ILC-Fehler</title></head><body><h1>ILC konnte die Seite nicht zusammensetzen.</h1></body></html>', styleRefs: [] });
      }
      if (url.pathname === '/fragment/controls') return html(controls());
      if (url.pathname === '/fragment/no-backup') return html(empty());
      if (url.pathname === '/fragment/backup') {
        const { project: id, release } = JSON.parse(Buffer.from(url.searchParams.get('appProps') ?? 'e30=', 'base64').toString());
        const project = projects.find(project => project.enabled && project.id === id);
        const version = releases.find(version => version === release);
        if (project?.enabled !== true || !version) return new Response(null, { status: 404 });
        const rows = backups.get(project.id) ?? [];
        const view = backupDeclaration(version);
        return html(`<section class="backup-panel" data-ilc-ssr aria-label="Backup-Plugin" data-panel-version="${version}" aria-busy="true">
<header class="panel-header"><div><h2>Backups für ${project.name}</h2><p>${view.description}</p></div><button class="primary" disabled>Backup erstellen</button></header>
<ul class="backups" aria-label="Gesicherte Stände">${rows.map(row => `<li><div><strong>${row.name}</strong><time datetime="${row.createdAt}">${row.createdAt.slice(0, 10)}</time></div><span class="complete">Gesichert</span></li>`).join('')}</ul></section>`);
      }
      return new Response(null, { status: 404 });
    },
  });

  let container: string | undefined;
  function stop() {
    registry.stop();
    if (container) {
      Bun.spawnSync(['docker', 'stop', '--time', '1', container], { stdout: 'ignore', stderr: 'ignore' });
      container = undefined;
    }
    rmSync(registryDir, { recursive: true, force: true });
  }

  try {
    container = docker('run', '--detach', '--rm', '--publish', '127.0.0.1::8233',
      '--env', 'NODE_ENV=production', '--env', 'REGISTRY_ADDR=' + registryOrigin,
      '--env', 'ILC_CLIENT_PROTOCOL=http', '--env', 'LAB_REGISTRY_PROXY=' + registryProxy,
      '--mount', 'type=bind,source=' + registryDir + ',target=/run/spitzli-lab,readonly',
      image, 'sh', '-c', 'node -e "$LAB_REGISTRY_PROXY" & exec npm start');
    const address = docker('port', container, '8233/tcp');
    if (!/^127\.0\.0\.1:[0-9]+$/.test(address)) throw new Error('ILC-Port ist nicht lokal gebunden.');
    const origin = 'http://' + address;
    for (let attempt = 0; attempt < 75; attempt += 1) {
      try {
        const response = await fetch(origin + '/ping', { signal: AbortSignal.timeout(1000) });
        if (response.ok) return { origin, stop };
      } catch {
        // The published port can appear before the composer is ready.
      }
      await Bun.sleep(200);
    }
    throw new Error('ILC wurde nicht bereit.\n' + docker('logs', '--tail', '12', container));
  } catch (error) {
    stop();
    throw error;
  }

  function app(name: string, kind: 'essential' | 'primary') {
    return {
      kind, spaBundle: consoleOrigin + '/ilc-js/' + name + '.js',
      ssr: { src: registryOrigin + '/fragment/' + name, timeout: 1000 },
      dependencies: {},
    };
  }
}

// Only the read-only fixture crosses the container boundary through this socket.
const registryProxy = `
const http = require('node:http');
http.createServer((request, response) => {
  const upstream = http.request({
    socketPath: '/run/spitzli-lab/registry.sock', path: request.url, method: request.method
  }, result => {
    response.writeHead(result.statusCode, result.headers);
    result.pipe(response);
  });
  upstream.on('error', () => response.writeHead(502).end());
  request.pipe(upstream);
}).listen(41200, '127.0.0.1');
`;

function docker(...args: string[]) {
  const result = Bun.spawnSync(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error('ILC Docker: ' + result.stderr.toString().trim());
  return result.stdout.toString().trim();
}

function html(content: string) {
  return new Response(content, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

function template() {
  const nav = modes.map(mode => `<a data-mode="${mode.id}" href="${link({ mode: mode.id, project: projects[0], release: releases[0] }).replaceAll('&', '&amp;')}"${mode.id === 'ilc' ? ' aria-current="page"' : ''}>${mode.label}</a>`).join('');
  return `<!doctype html><html lang="de">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ILC · Spitzli Plugin-Labor</title><link rel="stylesheet" href="/lab.css"></head>
<body><div class="shell"><aside class="sidebar"><a class="brand" href="/">Spitzli <span>Plugin-Labor</span></a><nav aria-label="Prototypen">${nav}</nav></aside>
<main><header class="lab-header"><h1>ILC</h1><p>Isomorphic Layout Composer setzt die Seite serverseitig aus Fragmenten zusammen.</p></header>
<ilc-slot id="controls"/>
<ilc-slot id="backup"/>
</main></div></body></html>`;
}

function controls() {
  return `<div class="controls"><label>Projekt <select name="project">${projects.map(project => `<option value="${project.id}">${project.name}</option>`).join('')}</select></label>
<label>Plugin-Version <select name="release">${releases.map(release => `<option value="${release}">${release}</option>`).join('')}</select></label></div>`;
}

function empty() {
  return '<p class="empty">Im Projekt <strong>Archiv</strong> ist das Backup-Plugin nicht installiert.</p>';
}
