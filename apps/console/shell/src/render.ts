import { render } from 'svelte/server';
import Page from './generated/page.js';
import type { PageModel } from './model.js';

export function renderPage(data: PageModel): string {
  return render(Page, { props: { data } }).body;
}
