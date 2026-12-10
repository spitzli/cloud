import '@luigi-project/container';
import type { LuigiContainer } from '@luigi-project/container';
import type { PanelContext } from './lab';

export function mountLuigi(container: HTMLElement, context: PanelContext, url: string) {
  const view = new URL(url, location.origin);
  if (view.origin !== location.origin ||
      !/^\/releases\/[12]\.0\.0\/luigi\.js$/.test(view.pathname) ||
      view.search || view.hash) throw new Error('Das Luigi-Modul ist nicht freigegeben.');

  const luigi = document.createElement('luigi-container') as Omit<LuigiContainer, 'context'> & { context: PanelContext };
  luigi.label = 'Backup-Plugin im Luigi-Container';
  luigi.webcomponent = { type: 'module' };
  luigi.noShadow = true;
  luigi.context = context;
  luigi.viewurl = view.href;
  container.replaceChildren(luigi);
  return () => luigi.remove();
}
