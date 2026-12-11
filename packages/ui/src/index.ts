export { UI_LIBRARY_VERSION } from './styles.js';

export function heading(level: 1 | 2 | 3, text: string): HTMLHeadingElement {
  const title = document.createElement(`h${level}`);
  title.className = 'spitzli-heading';
  title.textContent = text;
  return title;
}

export function text(content: string, muted = false): HTMLParagraphElement {
  const paragraph = document.createElement('p');
  if (muted) paragraph.className = 'spitzli-muted';
  paragraph.textContent = content;
  return paragraph;
}

export function card(...children: Node[]): HTMLElement {
  const element = document.createElement('div');
  element.className = 'spitzli-card spitzli-stack';
  element.append(...children);
  return element;
}

export function button(label: string, action: () => void, primary = false): HTMLButtonElement {
  const element = document.createElement('button');
  element.className = primary ? 'spitzli-button spitzli-button-primary' : 'spitzli-button';
  element.type = 'button';
  element.textContent = label;
  element.addEventListener('click', action);
  return element;
}

export function checkbox(label: string, onChange: () => void): {
  element: HTMLLabelElement;
  input: HTMLInputElement;
} {
  const element = document.createElement('label');
  element.className = 'spitzli-check';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.addEventListener('change', onChange);
  element.append(input, label);
  return { element, input };
}

export function mount(...children: Node[]) {
  const root = document.getElementById('spitzli-plugin');
  if (!root) throw new Error('Missing Spitzli UI plugin root');
  root.replaceChildren(...children);
}

export interface PluginContext {
  project: { id: string };
}

function isParentOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === value && (url.protocol === 'https:'
      || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
  } catch {
    return false;
  }
}

export function connectPlugin(
  parentOrigin: string,
  channel: string,
  onContext: (context: PluginContext) => void,
): () => void {
  if (window.parent === window || !isParentOrigin(parentOrigin) || !/^[A-Za-z0-9_-]{43}$/.test(channel)) {
    return () => {};
  }

  const { port1, port2 } = new MessageChannel();
  port1.onmessage = (event: MessageEvent<unknown>) => {
    if (typeof event.data !== 'object' || event.data === null) return;
    const message = event.data as { type?: unknown; version?: unknown; project?: { id?: unknown } };
    const id = message.project?.id;
    if (message.type !== 'spitzli.ui.context' || message.version !== 1
      || typeof id !== 'string' || !/^[1-9][0-9]{0,18}$/.test(id)) return;
    onContext({ project: { id } });
  };
  window.parent.postMessage({ type: 'spitzli.ui.ready', version: 1, channel }, parentOrigin, [port2]);
  return () => {
    port1.onmessage = null;
    port1.close();
  };
}
