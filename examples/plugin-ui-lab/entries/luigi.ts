import { backupMount } from './mount';
import type { Mount, PanelContext, Release } from '../src/lib/lab';

export function backupElement(release: Release) {
  return class BackupElement extends HTMLElement {
    private panelContext?: PanelContext;
    private dispose?: ReturnType<Mount>;

    set context(context: PanelContext) {
      this.panelContext = context;
      this.attachPanel();
    }

    connectedCallback() {
      this.attachPanel();
    }

    disconnectedCallback() {
      const dispose = this.dispose;
      this.dispose = undefined;
      void dispose?.();
    }

    private attachPanel() {
      if (this.isConnected && this.panelContext && !this.dispose) {
        this.dispose = backupMount(release)(this, this.panelContext);
      }
    }
  };
}
