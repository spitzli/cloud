import { createInstance } from '@module-federation/runtime';
import * as svelte from 'svelte';
import * as svelteClient from 'svelte/internal/client';
import { dependencies } from '../../package.json';
import type { FederationRelease } from './catalog';
import type { Mount } from './lab';

const version = dependencies.svelte;
const shareConfig = { singleton: true, requiredVersion: version, strictVersion: true };
const federation = createInstance({
  name: 'spitzli_lab',
  remotes: [],
  shared: {
    svelte: { version, lib: () => svelte, shareConfig },
    'svelte/internal/client': { version, lib: () => svelteClient, shareConfig },
  },
});

export async function loadFederatedMount(release: FederationRelease): Promise<Mount> {
  const match = /^\/artifacts\/federation\/([12])\.0\.0\/remoteEntry\.js$/.exec(release.entry);
  if (!match || release.name !== 'backup_v' + match[1]) throw new Error('Das Remote ist nicht freigegeben.');
  federation.registerRemotes([{ name: release.name, entry: new URL(release.entry, location.origin).href, type: 'module' }]);
  const remote = await federation.loadRemote<{ mount: Mount }>(release.name + '/backup');
  if (typeof remote?.mount !== 'function') throw new Error('Das Remote exportiert kein mount().');
  return remote.mount;
}
