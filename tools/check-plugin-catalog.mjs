// Compare the reviewed public inventory with the deployed catalog. No credentials or writes.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export async function publishedPlugins(getPage) {
  const entries = new Map();
  let total;
  for (let page = 1; ; page++) {
    const data = await getPage(page);
    if (!Array.isArray(data.plugins) || data.page !== page || !Number.isSafeInteger(data.total) ||
        data.total < 0 || (total !== undefined && data.total !== total)) {
      throw Error('Invalid or changing catalog pagination');
    }
    total = data.total;
    for (const plugin of data.plugins) {
      if (!plugin.id || entries.has(plugin.id)) throw Error('Missing or repeated catalog ID');
      entries.set(plugin.id, plugin);
    }
    if (entries.size === total) return [...entries.values()];
    if (entries.size > total || !data.plugins.length) throw Error('Incomplete catalog page');
  }
}

export function compare(inventory, entries) {
  return inventory.filter(repo => repo.role === 'plugin').map(({ name, tag }) => {
    const source = 'https://github.com/cloud-plugin/' + name;
    const plugin = entries.find(entry => entry.id === name);
    let status;
    if (!plugin) status = 'missing';
    else if (plugin.repoUrl !== source || (plugin.extensions?.sourceRepo && plugin.extensions.sourceRepo !== source))
      status = 'source mismatch';
    else if (plugin.status !== 'approved') status = 'not approved';
    else if (!tag || 'v' + plugin.latestVersion !== tag) status = 'version mismatch';
    else status = 'matched';
    return { name, tag, listed: plugin?.latestVersion ?? null, status };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const inventory = JSON.parse(readFileSync(new URL('../sdk/organization.json', import.meta.url), 'utf8'));
  const listed = await publishedPlugins(async page => {
    const url = new URL('https://plugins.spitzli.cloud/api/plugins');
    url.search = new URLSearchParams({ page, limit: 50 });
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw Error('Catalog returned HTTP ' + response.status);
    return response.json();
  });
  const result = compare(inventory, listed);
  console.table(result);
  if (result.some(entry => entry.status !== 'matched')) process.exitCode = 1;
}
