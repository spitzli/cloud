import type { Pilet, PiletEntry, SinglePiletApp } from 'piral-base';
import type { BackupDeclaration, Selection } from './lab';

type ESMEntry = Omit<Extract<PiletEntry, { spec: 'v2' }>, 'spec' | 'requireRef'> & { spec: 'esm' };

export function piralEntry(entry: ESMEntry): PiletEntry {
  // Piral accepts custom spec loaders, but its public entry union only lists built-in specs.
  return entry as unknown as PiletEntry;
}
export type FederationRelease = { name: string; entry: string };
export type Catalog = {
  module: string;
  federation: FederationRelease;
  luigi: string;
  piral: ESMEntry;
  hybrid: ESMEntry;
};

export async function catalog({ project, release }: Selection, signal?: AbortSignal): Promise<Catalog> {
  const response = await fetch('/api/ui/' + project.id + '/' + release, { signal });
  if (!response.ok) throw new Error('Das Backup-Plugin ist hier nicht installiert.');
  return response.json();
}

export async function declaration({ project, release }: Selection, signal: AbortSignal): Promise<BackupDeclaration> {
  const response = await fetch('/api/ui/' + project.id + '/' + release + '?renderer=declarative', { signal });
  if (!response.ok) throw new Error('Das Backup-Plugin ist hier nicht installiert.');
  const result = await response.json() as Partial<BackupDeclaration> | null;
  if (result?.schema !== 1 || result.version !== release ||
      typeof result.heading !== 'string' || typeof result.description !== 'string' ||
      result.action?.name !== 'create' || typeof result.action.label !== 'string' ||
      result.list?.source !== 'backups' || typeof result.list.label !== 'string' ||
      typeof result.list.status !== 'string') throw new Error('Unbekannte UI-Deklaration.');
  return result as BackupDeclaration;
}

/** Piral extension point for the lab's native ESM artifacts. */
export async function loadESMPilet(entry: PiletEntry | ESMEntry): Promise<Pilet> {
  if (!('link' in entry) || entry.spec !== 'esm') throw new Error('Unbekanntes Pilet-Format.');
  const url = new URL(entry.link, location.origin);
  if (url.origin !== location.origin ||
      !/^\/releases\/[12]\.0\.0\/(piral|hybrid)\.js$/.test(url.pathname) ||
      url.search || url.hash) throw new Error('Pilet-URL nicht freigegeben.');
  const app: SinglePiletApp = await import(/* @vite-ignore */ url.href);
  if (typeof app.setup !== 'function') throw new Error('Das Pilet exportiert kein setup().');
  return {
    ...entry,
    config: entry.config ?? {},
    dependencies: {},
    basePath: new URL('.', url).href,
    link: url.href,
    setup: app.setup,
  };
}
