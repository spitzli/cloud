import { expect, test } from 'bun:test';
import { compare, publishedPlugins } from './check-plugin-catalog.mjs';

test('catalog checks traverse all pages and distinguish approval, source and version', async () => {
  const inventory = ['a', 'b', 'c', 'd', 'e'].map(name => ({ name, tag: 'v0.1.0', role: 'plugin' }));
  const items = inventory.slice(0, 4).map(({ name }) => ({
    id: name, latestVersion: '0.1.0', status: 'approved', repoUrl: 'https://github.com/cloud-plugin/' + name,
  }));
  items[1].status = 'pending';
  items[2].latestVersion = '0.0.1';
  items[3].extensions = { sourceRepo: items[0].repoUrl };
  const entries = await publishedPlugins(page => ({ page, total: 4, plugins: items.slice((page-1)*2, page*2) }));
  inventory.push({ name: 'template', role: 'tooling' });
  expect(compare(inventory, entries).map(row => row.status)).toEqual([
    'matched', 'not approved', 'version mismatch', 'source mismatch', 'missing',
  ]);
});

test('missing or duplicate pages cannot make a partial catalog look complete', async () => {
  await expect(publishedPlugins(page => ({ page, total: 2, plugins: [] }))).rejects.toThrow('Incomplete');
  await expect(publishedPlugins(page => ({ page, total: 2, plugins: [{ id: 'a' }] }))).rejects.toThrow('repeated');
});
