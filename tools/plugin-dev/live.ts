import type { Kind } from './watch.js';

export type Draft = {
  method: string;
  input: string;
  search: string;
  target: string;
  scroll: number;
  expanded: boolean;
  focus: boolean;
};
type Update = { phase: 'ready' | 'building' | 'error'; revision: number; kind: Kind; message: string };
// Transfer edits to the next module in memory. Never persist request bodies or replay a write.
export function live(
  prefix: string,
  snapshot: () => Draft,
  dispose: () => void,
  refresh: () => void,
  setPhase: (phase: Update['phase'] | 'offline') => void,
) {
  if (!document.body.hasAttribute('data-watch')) return;
  const stream = new EventSource(prefix + '/__watch');
  let revision: number | undefined;
  let disconnected = false;
  let ticket = 0;
  const close = () => {
    stream.close();
    window.removeEventListener('pagehide', close);
  };
  window.addEventListener('pagehide', close);
  stream.onerror = () => {
    disconnected = true;
    setPhase('offline');
  };
  stream.onmessage = (event: MessageEvent<string>) => {
    const change = JSON.parse(event.data) as Update;
    const current = ++ticket;
    setPhase(change.phase);
    if (change.phase !== 'ready') return;
    const first = revision === undefined;
    const changed = revision !== change.revision;
    revision = change.revision;
    if (!first && changed && (change.kind === 'panel' || change.kind === 'sdk')) {
      void (async () => {
        const html = await fetch('/', { cache: 'no-store' });
        if (!html.ok) throw Error();
        const page = new DOMParser().parseFromString(await html.text(), 'text/html');
        const style = page.querySelector('style');
        const old = document.querySelector('style');
        const script = page.querySelector("script[src='/panel.js']");
        if (!style || !old || !script || !page.getElementById('method')) throw Error();
        const moduleUrl = '/panel.js?hmr=' + change.revision;
        const next = (await import(moduleUrl)) as { mount: (draft: Draft) => void };
        if (ticket !== current) return;
        const saved = snapshot();
        const previous = document.body;
        script.remove();
        old.replaceWith(style);
        previous.replaceWith(page.body);
        try {
          next.mount(saved);
        } catch (error) {
          style.replaceWith(old);
          document.body.replaceWith(previous);
          throw error;
        }
        close();
        dispose();
      })().catch(() => {
        if (ticket === current) setPhase('error');
      });
    } else if (disconnected || (!first && changed)) refresh();
    disconnected = false;
  };
  return close;
}
