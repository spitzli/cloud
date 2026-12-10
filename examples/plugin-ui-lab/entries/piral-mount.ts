import { backupMount } from './mount';
import type { Mount, Release } from '../src/lib/lab';

export function setupPanel(release: Release) {
  return (api: { registerPanel: (mount: Mount) => void }) => api.registerPanel(backupMount(release));
}
