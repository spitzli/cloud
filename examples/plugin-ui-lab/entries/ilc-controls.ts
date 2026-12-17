import { link, modes, projects, releases, selection } from '../src/lib/lab';

let cleanup: (() => void) | undefined;

export async function mount({ domElementGetter }: { domElementGetter: () => HTMLElement }) {
  const root = domElementGetter();
  // ILC keeps this shell slot mounted across project and revision changes.
  const project = root.querySelector<HTMLSelectElement>('[name=project]')!;
  const version = root.querySelector<HTMLSelectElement>('[name=release]')!;
  const controls = new AbortController();
  const options = { signal: controls.signal };
  function sync() {
    const current = selection();
    project.value = current.project.id;
    version.value = current.release;
    for (const mode of modes) {
      document.querySelector<HTMLAnchorElement>('[data-mode="' + mode.id + '"]')!.href = link({ ...current, mode: mode.id });
    }
  }
  function change() {
    const chosenProject = projects.find(item => item.id === project.value)!;
    const release = releases.find(item => item === version.value)!;
    history.pushState(history.state, '', link({ mode: 'ilc', project: chosenProject, release }));
    sync();
  }
  project.addEventListener('change', change, options);
  version.addEventListener('change', change, options);
  window.addEventListener('popstate', sync, options);
  cleanup = () => controls.abort();
  sync();
}

export async function bootstrap() {}
export async function unmount() { cleanup?.(); }
