import { mountRootParcel } from 'single-spa';
import type { Mount, PanelContext } from './lab';

export function mountParcel(container: HTMLElement, context: PanelContext, mount: Mount) {
  // Retire this slot immediately on navigation, then let the parcel finish its cleanup.
  const slot = document.createElement('div');
  container.append(slot);
  let unmount: ReturnType<Mount> | undefined;
  const parcel = mountRootParcel({
    async bootstrap() {},
    async mount({ domElement }) {
      unmount = mount(domElement, context);
    },
    async unmount() {
      await unmount?.();
    },
  }, { domElement: slot });

  return {
    ready: parcel.mountPromise,
    async dispose() {
      slot.remove();
      await parcel.mountPromise.then(() => parcel.unmount(), () => undefined);
    },
  };
}
