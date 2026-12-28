// Build the same project a CLI user gets and load its release in the real
// plugin host. All HTTP requests are intercepted in Chromium.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createPluginHost } from '../../apps/console/plugin-host';
import { loadUiPlugins } from '../../apps/console/plugin-registry';

const temp = mkdtempSync(join(tmpdir(), 'backup-planner-'));
const project = join(temp, 'backup-planner');
const cli = resolve(import.meta.dir, '../../tools/cli-project.ts');
function bun(cwd: string, ...args: string[]) {
  execFileSync(process.execPath, ['--no-env-file', ...args], { cwd, stdio: 'inherit' });
}

try {
  bun(temp, cli, 'create', project, 'backup-planner');
  for (const name of ['src', 'plugin.json']) {
    cpSync(join(import.meta.dir, name), join(project, name), { recursive: true });
  }
  const workflow = Bun.YAML.parse(readFileSync(join(project, '.github/workflows/release.yml'), 'utf8')) as {
    on: Record<string, unknown>;
  };
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  execFileSync('node', ['--check', '.github/release.mjs'], { cwd: project });
  const version = execFileSync('python3', ['-I', '.github/versions.py'], { cwd: project, encoding: 'utf8' });
  assert.equal(version.trim(), '0.1.0');

  bun(project, 'install', '--ignore-scripts');
  bun(project, 'run', 'check');
  bun(project, 'test');
  bun(project, 'run', 'build');
  bun(project, cli, 'validate', project);

  const id = '9007199254740993';
  const parent = 'https://console.example';
  const origin = 'https://plugins.example';
  const dist = join(project, 'dist');
  const sha256 = createHash('sha256').update(readFileSync(join(dist, 'manifest.json'))).digest('hex');
  const registry = loadUiPlugins({ origin, releases: [{ manifest: 'manifest.json', sha256, projects: [id] }] }, dist, parent);
  assert(registry);
  assert.equal(registry.forProject('42').length, 0);
  const contribution = registry.forProject(id)[0];
  assert(contribution?.type === 'page');
  const host = createPluginHost(registry, parent);
  const channel = randomBytes(32).toString('base64url');
  const frameURL = contribution.src + '?' + new URLSearchParams({ parent, channel });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const url = route.request().url();
      if (url === parent + '/') {
        await route.fulfill({ contentType: 'text/html', body: `
          <script>
            window.addEventListener('message', event => {
              if (event.source === document.querySelector('iframe').contentWindow &&
                  event.data.type === 'spitzli.ui.ready' && event.data.channel === '${channel}') {
                event.ports[0].postMessage({ type: 'spitzli.ui.context', version: 1, project: { id: '${id}' } });
              }
            });
          </script>
          <style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style>
          <iframe sandbox="allow-scripts" src="${frameURL}"></iframe>` });
      } else if (url === frameURL) {
        const response = host(new Request(url));
        await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
      } else {
        errors.push('Unexpected request to ' + url);
        await route.abort();
      }
    });
    await page.goto(parent);
    const frame = page.frameLocator('iframe');
    await frame.getByText('Project ' + id).waitFor();
    await frame.getByText('480 GiB required').waitFor();
    assert(await frame.locator('html').evaluate(node => node.scrollWidth <= node.clientWidth));
    await frame.getByRole('checkbox').check();
    await frame.getByText('448 GiB over budget', { exact: false }).waitFor();
    await frame.getByLabel('Retention (days)').fill('0');
    await frame.getByRole('alert').waitFor();
    assert.equal(await frame.getByText('960 GiB required').count(), 0);
    await frame.getByRole('button', { name: 'Reset example' }).click();
    await frame.getByText('480 GiB required').waitFor();
    assert.equal(await frame.getByRole('checkbox').isChecked(), false);
    assert.deepEqual(errors, []);
    console.log('Backup planner passed the isolated frame, context, inputs and reset checks.');
  } finally {
    await browser.close();
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
