let placeholder: HTMLParagraphElement | undefined;

export async function bootstrap() {}
export async function mount({ domElementGetter }: { domElementGetter: () => HTMLElement }) {
  const slot = domElementGetter();
  placeholder = slot.querySelector('p.empty') ?? document.createElement('p');
  placeholder.className = 'empty';
  placeholder.textContent = 'Im Projekt Archiv ist das Backup-Plugin nicht installiert.';
  slot.replaceChildren(placeholder);
}
export async function unmount() { placeholder?.remove(); }
