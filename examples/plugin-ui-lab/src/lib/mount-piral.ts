import { createListener, startLoadingPilets } from 'piral-base';
import type { PiletApi, PiletsLoading } from 'piral-base';
import { loadESMPilet, piralEntry, type Catalog } from './catalog';
import type { Mount } from './lab';

export function loadMountPilet(entry: Catalog['hybrid']): Promise<Mount> {
  return new Promise((resolve, reject) => {
    let mount: Mount | undefined;
    const loader = startLoadingPilets({
      fetchPilets: async () => [piralEntry(entry)],
      loadPilet: loadESMPilet,
      // piral-core augments PiletApi with React methods. The hybrid pilet only uses registerPanel.
      createApi: meta => ({
        ...createListener(),
        meta,
        registerPanel(panel: Mount) { mount = panel; },
      } as unknown as PiletApi),
    });
    const onLoaded: PiletsLoading = (error, _, loaded) => {
      if (!loaded) return;
      loader.disconnect(onLoaded);
      if (error || !mount) reject(error ?? new Error('Das Pilet hat kein Panel registriert.'));
      else resolve(mount);
    };
    loader.connect(onLoaded);
  });
}
