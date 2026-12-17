import { mount, unmount } from 'svelte';
import BackupPanel from './BackupPanel.svelte';
import type { BackupDeclaration, PanelContext } from './lab';

export function mountDeclaration(target: HTMLElement, context: PanelContext, declaration: BackupDeclaration) {
  const panel = mount(BackupPanel, { target, props: { context, declaration } });
  return () => unmount(panel);
}
