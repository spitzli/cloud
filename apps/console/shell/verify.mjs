import { strict as assert } from 'node:assert';
import { server } from './build/shell.js';
import { renderPage } from './src/render.ts';

await server.init({ env: {} });
const request = () => new Request('http://localhost/');
const options = { getClientAddress: () => '127.0.0.1' };
assert.equal((await server.respond(request(), options)).status, 404);
await Promise.all(
  ['customer', 'operator'].map(async (audience) => {
    const data = {
      title: 'Example ' + audience,
      path: '/plugins/demo',
      home: '/',
      branded: false,
      operator: audience === 'operator',
      error: false,
      links: [['/plugins', 'integrations', 'Plugins']],
      wordmark: 'Fixture',
      options: { logout: { csrf: 'fixture-' + audience } },
      content: '<article>Sample content</article>',
      copy: {
        skip: 'Skip',
        headline: 'Hello',
        subline: 'World',
        navigation: 'Main',
        menu: 'Menu',
        signOut: 'Sign out',
        area: 'Console',
      },
    };
    const response = await server.respond(request(), { ...options, platform: { consolePage: data } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const html = await response.text();
    assert.ok(
      html.includes(renderPage(data)),
      'The Kit route must render the same shell as the synchronous Bun controllers',
    );
    assert.equal(html.split('fixture-' + audience).length, 2, 'A token belongs only in its own form');
    assert.doesNotMatch(html, /<script\b/i);
  }),
);
console.log('Console SvelteKit route and synchronous Bun SSR agree');
