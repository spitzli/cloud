import { error, type ServerLoad } from '@sveltejs/kit';
import type { PageModel } from '../model.js';

// A Kit host can supply an authenticated model in its server adapter. Direct
// standalone requests have no model and cannot select a user or an audience.
export const prerender = false;
export const csr = false;
export const load: ServerLoad = ({ platform, setHeaders }) => {
  setHeaders({ 'cache-control': 'no-store' });
  const host: { consolePage?: PageModel } | undefined = platform;
  const model = host?.consolePage;
  if (!model) error(404);
  return model;
};
