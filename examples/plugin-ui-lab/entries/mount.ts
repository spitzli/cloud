import { mount, unmount } from 'svelte';
import BackupPanel from '../src/lib/BackupPanel.svelte';
import { backupDeclaration, type Mount, type Release } from '../src/lib/lab';

export function backupMount(release: Release): Mount {
  return (target, context) => {
    const panel = mount(BackupPanel, { target, props: { context, declaration: backupDeclaration(release) } });
    return () => unmount(panel);
  };
}
