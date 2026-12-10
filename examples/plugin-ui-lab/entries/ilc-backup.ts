import { backupMount } from './mount';
import { context, projects, releases, type Mount } from '../src/lib/lab';

let cleanup: ReturnType<Mount> | undefined;
let controller: AbortController | undefined;

export async function mount({ domElementGetter, getCurrentPathProps }: {
  domElementGetter: () => HTMLElement;
  getCurrentPathProps: () => { project: string; release: string };
}) {
  const { project: id, release: tag } = getCurrentPathProps();
  const project = projects.find(project => project.id === id && project.enabled);
  const release = releases.find(release => release === tag);
  if (!project?.enabled || !release) throw new Error('Dieses Projekt hat kein passendes Backup-Release.');
  const slot = domElementGetter();
  slot.replaceChildren();
  controller = new AbortController();
  cleanup = backupMount(release)(slot, context(project, controller.signal));
}

export async function bootstrap() {}
export async function unmount() {
  controller?.abort();
  await cleanup?.();
}
