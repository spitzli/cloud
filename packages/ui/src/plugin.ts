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

function connect(
  parentOrigin: string,
  channel: string,
  receive: (message: Record<string, unknown>) => void,
): () => void {
  if (window.parent === window || !isParentOrigin(parentOrigin) || !/^[A-Za-z0-9_-]{43}$/.test(channel)) {
    return () => {};
  }

  const { port1, port2 } = new MessageChannel();
  port1.onmessage = (event: MessageEvent<unknown>) => {
    if (typeof event.data !== 'object' || event.data === null || Array.isArray(event.data)) return;
    const message = event.data as Record<string, unknown>;
    if (message.type === 'spitzli.ui.context' && message.version === 1) receive(message);
  };
  window.parent.postMessage({ type: 'spitzli.ui.ready', version: 1, channel }, parentOrigin, [port2]);
  return () => {
    port1.onmessage = null;
    port1.close();
  };
}

export function connectPlugin(
  parentOrigin: string,
  channel: string,
  onContext: (context: PluginContext) => void,
): () => void {
  return connect(parentOrigin, channel, message => {
    const id = (message.project as { id?: unknown } | undefined)?.id;
    if (typeof id !== 'string' || !/^[1-9][0-9]{0,18}$/.test(id)) return;
    onContext({ project: { id } });
  });
}

export interface PanelPluginContext {
  scope: 'operator' | 'account';
  locale: 'en' | 'de';
  plugin: string;
  contribution: string;
}

function isPluginId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(value);
}

/** Receive display context on a deployment-approved operator or account page. */
export function connectPanelPlugin(
  parentOrigin: string,
  channel: string,
  onContext: (context: PanelPluginContext) => void,
): () => void {
  return connect(parentOrigin, channel, message => {
    const { scope, locale, plugin, contribution } = message;
    if (Object.keys(message).length !== 6 || (scope !== 'operator' && scope !== 'account')
      || (locale !== 'en' && locale !== 'de') || !isPluginId(plugin) || !isPluginId(contribution)) return;
    onContext({ scope, locale, plugin, contribution });
  });
}
