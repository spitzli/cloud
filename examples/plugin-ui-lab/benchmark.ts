import assert from 'node:assert/strict';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { env } from 'node:process';
import { chromium } from 'playwright';
import type { CDPSession, Page, Response } from 'playwright';
import { modes, type Mode } from './src/lib/lab';

const samples = Number(process.env.PLUGIN_UI_LAB_SAMPLES ?? 24);
const requested = process.env.PLUGIN_UI_LAB_BENCH_MODES?.split(',');
const activeModes = modes.filter(mode => !requested || requested.includes(mode.id));
assert(activeModes.length && (!requested || activeModes.length === requested.length), 'Unknown or duplicate benchmark mode');

const port = Number(process.env.PLUGIN_UI_LAB_BENCH_PORT ?? 41738);
const origin = 'http://127.0.0.1:' + port;
const output = process.env.PLUGIN_UI_LAB_BENCH_OUTPUT ?? join(import.meta.dir, 'bench-results', 'results.json');
const profiles = [
  { id: 'local', cpu: 1, latency: 0, down: null, up: null },
  { id: 'throttled', cpu: 4, latency: 75, down: 10_000_000 / 8, up: 4_000_000 / 8 },
] as const;
type Profile = typeof profiles[number];
type Scope = Awaited<ReturnType<typeof openPage>>;
type Phase = 'cold' | 'warm' | 'project' | 'upgrade' | 'rollback' | 'disabled' | 'create';

assert(Number.isSafeInteger(samples) && samples > 0, 'PLUGIN_UI_LAB_SAMPLES needs a positive integer');
const browser = await chromium.launch();
const result = {
  generatedAt: new Date().toISOString(),
  environment: {
    browser: browser.version(), bun: Bun.version, platform: platform(), release: release(), arch: arch(),
    cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem(),
    viewport: { width: 1280, height: 800 },
  },
  profiles,
  samples,
  modes: activeModes.map(mode => mode.id),
  observations: [] as Array<{
    mode: Mode; profile: Profile['id']; phase: Phase; ms: number; firstPanelMs?: number;
    resources?: Awaited<ReturnType<typeof payload>>;
    renderer?: { scriptMs: number; taskMs: number; documents: number; nodes: number; heapBytes: number };
  }>,
  soak: [] as Array<{ mode: Mode; cycles: number; before: Awaited<ReturnType<typeof metrics>>; after: Awaited<ReturnType<typeof metrics>> }>,
};

async function fixture<T>(work: () => Promise<T>, ilc = true): Promise<T> {
  const process = Bun.spawn([Bun.which('bun')!, 'server.ts'], {
    cwd: import.meta.dir, env: { ...env, PLUGIN_UI_LAB_PORT: String(port), PLUGIN_UI_LAB_WITH_ILC: ilc ? '1' : '0' }, stdout: 'pipe', stderr: 'inherit',
  });
  const reader = process.stdout.getReader();
  try {
    const start = await reader.read();
    assert.match(new TextDecoder().decode(start.value), /Spitzli Plugin-Labor/);
    return await work();
  } finally {
    reader.releaseLock();
    if (process.exitCode === null) process.kill();
    await process.exited;
  }
}

async function openPage(profile: Profile) {
  const context = await browser.newContext({ viewport: result.environment.viewport });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  if (profile.cpu !== 1) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpu });
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditionsByRule', {
      offline: false,
      matchedNetworkConditions: [{
        urlPattern: '', latency: profile.latency, downloadThroughput: profile.down, uploadThroughput: profile.up,
      }],
    });
  }
  await page.addInitScript(() => {
    const now = () => performance.timeOrigin + performance.now();
    const seen = new WeakMap<Element, { at: number; rows: number }>();
    let actionAt = 0;
    let firstPanelAt = 0;
    new MutationObserver(() => {
      if (!firstPanelAt && document.querySelector('[data-panel-version]')) firstPanelAt = now();
      const current = document.querySelector('[data-panel-version][aria-busy=false], p.empty');
      if (!current) return;
      const rows = current.querySelectorAll('li').length;
      if (seen.get(current)?.rows !== rows) seen.set(current, { at: now(), rows });
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-busy'] });
    document.addEventListener('change', () => { actionAt = now(); }, true);
    document.addEventListener('click', event => {
      if (event.target instanceof Element && event.target.closest('button.primary')) actionAt = now();
    }, true);
    Object.defineProperty(globalThis, '__labTiming', {
      value: { seen, action: () => actionAt, firstPanel: () => firstPanelAt },
    });
  });
  const resources: Response[] = [];
  const errors: string[] = [];
  page.on('response', response => resources.push(response));
  page.on('pageerror', error => errors.push(error.message));
  return { page, context, cdp, resources, errors };
}

function path(mode: Mode, project = 'studio') {
  if (mode === 'ilc') return '/ilc/' + project + '/1.0.0';
  return mode === 'piral' ? '/piral?project=' + project : '/?mode=' + mode + '&project=' + project;
}

function panel(page: Page, project: 'Studio' | 'Shop', release: '1.0.0' | '2.0.0') {
  return page.locator('[data-panel-version="' + release + '"][aria-busy="false"]')
    .filter({ hasText: 'Backups für ' + project });
}

async function observed(element: ReturnType<Page['locator']>) {
  await element.waitFor();
  return element.evaluate(node => {
    const clock = Reflect.get(globalThis, '__labTiming');
    const when = clock.seen.get(node);
    if (!when) throw new Error('Messpunkt fehlt.');
    return { at: Number(when.at), action: Number(clock.action()), firstPanel: Number(clock.firstPanel()) };
  });
}

async function select(page: Page, name: string, value: string) {
  await page.getByLabel(name).selectOption(value);
  return page.evaluate(() => Number(Reflect.get(globalThis, '__labTiming').action()));
}

async function payload(responses: Response[]) {
  let totalBytes = 0;
  let jsBytes = 0;
  let estimatedGzipJsBytes = 0;
  let jsRequests = 0;
  const successful = responses.filter(response => response.ok());
  const bodies = await Promise.all(successful.map(async response => ({
    body: await response.body(),
    javascript: /javascript|ecmascript/.test(response.headers()['content-type'] ?? ''),
  })));
  for (const { body, javascript } of bodies) {
    totalBytes += body.byteLength;
    if (javascript) {
      jsBytes += body.byteLength;
      estimatedGzipJsBytes += gzipSync(body).byteLength;
      jsRequests += 1;
    }
  }
  return { totalBytes, jsBytes, estimatedGzipJsBytes, requests: successful.length, jsRequests };
}

async function metrics(cdp: CDPSession) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const data = Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
  return {
    scriptMs: data.ScriptDuration * 1000, taskMs: data.TaskDuration * 1000,
    documents: data.Documents, nodes: data.Nodes, heapBytes: data.JSHeapUsedSize,
  };
}

function record(mode: Mode, profile: Profile, phase: Phase, ms: number, extra: {
  resources?: Awaited<ReturnType<typeof payload>>; renderer?: Awaited<ReturnType<typeof metrics>>; firstPanelMs?: number;
} = {}) {
  assert(Number.isFinite(ms) && ms >= 0, 'Invalid timing for ' + mode + ' ' + phase + ': ' + ms);
  result.observations.push({ mode, profile: profile.id, phase, ms, ...extra });
}

async function coldStart(mode: Mode, scope: Scope, disabled = false) {
  await scope.page.goto(origin + path(mode, disabled ? 'archiv' : 'studio'), { waitUntil: 'commit' });
  const navigationStart = await scope.page.evaluate(() => performance.timeOrigin);
  const target = disabled ? scope.page.locator('p.empty') : panel(scope.page, 'Studio', '1.0.0');
  const timing = await observed(target);
  return { ms: timing.at - navigationStart, firstPanelMs: disabled ? undefined : timing.firstPanel - navigationStart };
}

async function trial(mode: Mode, profile: Profile) {
  const active = await openPage(profile);
  try {
    const cold = await coldStart(mode, active);
    const coldResponses = active.resources.slice();
    const renderer = await metrics(active.cdp);
    record(mode, profile, 'cold', cold.ms, { firstPanelMs: cold.firstPanelMs, resources: await payload(coldResponses), renderer });
    const project = await select(active.page, 'Projekt', 'shop');
    record(mode, profile, 'project', (await observed(panel(active.page, 'Shop', '1.0.0'))).at - project);
    const upgrade = await select(active.page, 'Plugin-Version', '2.0.0');
    record(mode, profile, 'upgrade', (await observed(panel(active.page, 'Shop', '2.0.0'))).at - upgrade);
    const rollback = await select(active.page, 'Plugin-Version', '1.0.0');
    record(mode, profile, 'rollback', (await observed(panel(active.page, 'Shop', '1.0.0'))).at - rollback);
    await select(active.page, 'Projekt', 'archiv');
    await active.page.locator('p.empty').waitFor();
    assert.equal(await active.page.locator('iframe, [data-panel-version]').count(), 0);
    const warm = await select(active.page, 'Projekt', 'studio');
    record(mode, profile, 'warm', (await observed(panel(active.page, 'Studio', '1.0.0'))).at - warm);
    assert.deepEqual(active.errors, [], mode + ' active');
  } finally {
    await active.context.close();
  }

  const disabled = await openPage(profile);
  try {
    const cold = await coldStart(mode, disabled, true);
    const resources = disabled.resources.slice();
    assert(!resources.some(response => /\/releases\/|\/frame\/|\/luigi\/|\/api\/backups|\/artifacts\/federation\//.test(new URL(response.url()).pathname)));
    record(mode, profile, 'disabled', cold.ms, { resources: await payload(resources) });
    assert.deepEqual(disabled.errors, [], mode + ' disabled');
  } finally {
    await disabled.context.close();
  }
}

async function writesAndSoak(mode: Mode) {
  const local = profiles[0];
  const scope = await openPage(local);
  try {
    await coldStart(mode, scope);
    const target = panel(scope.page, 'Studio', '1.0.0');
    for (let index = 1; index <= samples; index += 1) {
      await target.getByRole('button', { name: 'Backup erstellen' }).click();
      await target.getByText('Studio · Backup ' + index, { exact: true }).waitFor();
      const timing = await observed(target);
      record(mode, local, 'create', timing.at - timing.action);
    }

    // Warm both versions before the repeated mount/unmount baseline.
    await select(scope.page, 'Plugin-Version', '2.0.0');
    await observed(panel(scope.page, 'Studio', '2.0.0'));
    await select(scope.page, 'Plugin-Version', '1.0.0');
    await observed(target);
    await scope.cdp.send('HeapProfiler.collectGarbage');
    const before = await metrics(scope.cdp);
    for (let cycle = 0; cycle < 30; cycle += 1) {
      await select(scope.page, 'Projekt', 'archiv');
      await scope.page.locator('p.empty').waitFor();
      assert.equal(await scope.page.locator('iframe, [data-panel-version]').count(), 0);
      await select(scope.page, 'Projekt', 'studio');
      await observed(target);
      assert.equal(await target.count(), 1);
      assert.equal(await scope.page.locator('iframe').count(), 0);
    }
    await scope.cdp.send('HeapProfiler.collectGarbage');
    const after = await metrics(scope.cdp);
    assert.deepEqual(scope.errors, [], mode + ' soak');
    result.soak.push({ mode, cycles: 30, before, after });
  } finally {
    await scope.context.close();
  }
}

try {
  await fixture(async () => {
    for (const profile of profiles) {
      for (const { id } of activeModes) await trial(id, profile);
      result.observations.length -= activeModes.length * 6;
      for (let round = 0; round < samples; round += 1) {
        for (let offset = 0; offset < activeModes.length; offset += 1) {
          const mode = activeModes[(round + offset) % activeModes.length];
          await trial(mode.id, profile);
        }
        if ((round + 1) % 4 === 0 || round + 1 === samples) console.log(profile.id + ': ' + (round + 1) + '/' + samples + ' Runden');
      }
    }
  }, activeModes.some(mode => mode.id === 'ilc'));
  for (const { id, label } of activeModes) {
    await fixture(() => writesAndSoak(id), id === 'ilc');
    console.log(label + ': Backup-Aktionen und 30 Öffnen/Schließen-Zyklen');
  }
  await Bun.write(output, JSON.stringify(result, null, 2) + '\n');
  console.log(output);
} finally {
  await browser.close();
}
