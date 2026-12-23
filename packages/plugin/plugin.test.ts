import { expect, test } from 'bun:test';
import { Code, createRouterTransport } from '@connectrpc/connect';
import { chromium } from 'playwright';
import { Iam } from '../client/src/gen/spitzli/iam/v1/iam_pb.js';
import { createPluginContext, defineSandbox } from './src/index.js';

const transport = createRouterTransport(() => {});
const auth = {subject: 'demo', permissions: ['profile.read']};
const scope = {kind: 'project', id: '9223372036854775807'} as const;

test('a context copies only host-selected identity metadata and snapshots UI hints', () => {
  const session = {...auth, permissions: [...auth.permissions], accessToken: 'never-copy'};
  const location = {...scope, csrf: 'never-copy'};
  const settings = {filters: [{region: 'fsn1'}]};
  const context = createPluginContext({transport, scope: location, auth: session, settings, capabilities: ['catalog']});
  session.permissions.push('profile.write');
  settings.filters[0]!.region = 'hel1';
  expect(context.scope).toEqual(scope);
  expect(context.auth).toEqual(auth);
  expect(context.can('profile.read')).toBeTrue();
  expect(context.can('profile.write')).toBeFalse();
  expect(context.supports('catalog')).toBeTrue();
  expect(context.supports('power')).toBeFalse();
  expect(context.locale).toBe('en');
  expect(context.theme).toBe('system');
  expect(context.settings).toEqual({filters: [{region: 'fsn1'}]});
  expect(Object.isFrozen(context.settings.filters)).toBeTrue();
  expect(Object.isFrozen(context.auth.permissions)).toBeTrue();
  expect(context).not.toHaveProperty('transport');
});

test('project IDs stay signed 64-bit decimal strings', () => {
  for (const id of ['9223372036854775808', '0', '-1', '01', '1e3', '']) {
    expect(() => createPluginContext({transport, auth, scope: {kind: 'project', id}})).toThrow(TypeError);
  }
  expect(createPluginContext({transport, auth, scope: {kind: 'operator'}}).scope).toEqual({kind: 'operator'});
});

test('each scenario uses the generated Connect interface with fresh state and no network fallback', async () => {
  const definition = defineSandbox({
    id: 'test.iam',
    service: Iam,
    scenarios: ['populated', 'empty'],
    create(scenario) {
      let count = 0;
      return {
        getIamPolicy(_, ctx) {
          return {etag: [scenario, ++count, ctx.requestHeader.get('x-request-id')].join('/')};
        },
      };
    },
  });
  const start = () => createPluginContext({
    transport: createRouterTransport(router => router.service(definition.service, definition.create('populated'))),
    auth, scope,
  }).client(Iam);
  const a = start();
  const b = start();
  expect((await a.getIamPolicy({}, {headers: {'x-request-id': 'first'}})).etag).toBe('populated/1/first');
  expect((await a.getIamPolicy({})).etag).toBe('populated/2/');
  expect((await b.getIamPolicy({})).etag).toBe('populated/1/');
  const failure: unknown = await a.setIamPolicy({}).catch((error: unknown) => error);
  expect(failure).toMatchObject({code: Code.Unimplemented});
  expect(() => definition.create('live')).toThrow(RangeError);
  expect(() => defineSandbox({...definition, scenarios: []})).toThrow(TypeError);
  expect(() => defineSandbox({...definition, scenarios: ['empty', 'empty']})).toThrow(TypeError);
  expect(() => defineSandbox({...definition, id: '../example'})).toThrow(TypeError);
});

test('the ESM entry loads in a browser without Node or a framework', async () => {
  const result = await Bun.build({entrypoints: [import.meta.dir + '/src/index.ts'], target: 'browser'});
  expect(result.success).toBeTrue();
  const source = await result.outputs[0]!.text();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => route.fulfill({contentType: 'text/javascript', body: source}));
    const exports = await page.evaluate(async () => {
      const url = 'https://sandbox.example/plugin.js';
      const api = await import(url) as typeof import('./src/index.js');
      return [typeof api.createPluginContext, typeof api.defineSandbox];
    });
    expect(exports).toEqual(['function', 'function']);
  } finally {
    await browser.close();
  }
});

test('host routes work on dedicated domains and arbitrary local mounts', () => {
  for (const prefix of ['', '/staff', '/operator']) {
    const routes={settings: prefix+'/plugins/hetzner/settings'};
    const ui=createPluginContext({transport,auth,scope,routes,services:[]});
    routes.settings='/changed';
    expect(ui.href('settings')).toBe(prefix+'/plugins/hetzner/settings');
    expect(ui.href('unknown')).toBeUndefined();
    expect(()=>ui.client(Iam)).toThrow();
  }
  for(const path of ['//example.org','https://example.org','/../admin','/a%2fb'])
    expect(()=>createPluginContext({transport,auth,scope,routes:{settings:path}})).toThrow();
});
