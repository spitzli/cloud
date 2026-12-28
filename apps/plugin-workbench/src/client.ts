import { mount as render, unmount } from 'svelte';
import Page from './routes/+page.svelte';
import type { Draft } from '../../../tools/plugin-dev/live.js';

export function mount(draft?: Draft) {
  const target = document.getElementById('app')!;
  target.replaceChildren();
  const instance = render(Page, {
    target,
    props: {
      draft,
      dispose: () => {
        void unmount(instance);
      },
    },
  });
}
if (!new URL(import.meta.url).searchParams.has('hmr')) mount();
