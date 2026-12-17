export const modes = [
  { id: 'mount', label: 'Mount', summary: 'SvelteKit lädt ein ES-Modul und hängt das Panel in die Seite ein.' },
  { id: 'piral', label: 'Piral', summary: 'Pirals React-Shell lädt ein Pilet und rendert dessen registrierte Seite.' },
  { id: 'piral-mount', label: 'Piral + Mount', summary: 'piral-base lädt das Pilet. SvelteKit hängt dessen Panel über mount() ein.' },
  { id: 'declarative', label: 'Deklarativ', summary: 'Die Console rendert das Panel aus einer JSON-Beschreibung mit eigenen Komponenten.' },
  { id: 'federation', label: 'Module Federation', summary: 'Die Console lädt ein versioniertes Remote und teilt die Svelte-Runtime mit dem Panel.' },
  { id: 'single-spa', label: 'single-spa', summary: 'Die Console lädt das ES-Modul. Ein single-spa Parcel verwaltet Mount und Unmount.' },
  { id: 'luigi', label: 'Luigi Web Component', summary: 'Luigi Container lädt ein versioniertes Custom Element mit dem Backup-Panel.' },
  { id: 'ilc', label: 'ILC', summary: 'Isomorphic Layout Composer setzt die Seite serverseitig aus Fragmenten zusammen.' },
] as const;

export const projects = [
  { id: 'studio', name: 'Studio', enabled: true },
  { id: 'shop', name: 'Shop', enabled: true },
  { id: 'archiv', name: 'Archiv', enabled: false },
] as const;
export type Project = typeof projects[number];
export type Mode = typeof modes[number]['id'];
export const releases = ['1.0.0', '2.0.0'] as const;
export type Release = typeof releases[number];
export type Selection = { mode: Mode; project: Project; release: Release };
export type Backup = { name: string; createdAt: string };
export type Action = 'list' | 'create';
export type PanelContext = {
  project: Project['name'];
  run: (action: Action) => Promise<Backup[]>;
};
export type Mount = (container: HTMLElement, context: PanelContext) => () => void | Promise<void>;

export function selection(): Selection {
  const { pathname, searchParams } = new URL(location.href);
  const ilc = /^\/ilc\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (ilc) return {
    mode: 'ilc',
    project: projects.find(project => project.id === ilc[1]) ?? projects[0],
    release: releases.find(release => release === ilc[2]) ?? releases[0],
  };
  return {
    mode: pathname === '/piral' ? 'piral' : modes.find(mode => mode.id !== 'piral' && mode.id !== 'ilc' && mode.id === searchParams.get('mode'))?.id ?? 'mount',
    project: projects.find(project => project.id === searchParams.get('project')) ?? projects[0],
    release: releases.find(release => release === searchParams.get('release')) ?? releases[0],
  };
}

export function link({ mode, project, release }: Selection): string {
  if (mode === 'ilc') return '/ilc/' + project.id + '/' + release;
  const query = new URLSearchParams({ project: project.id, release });
  if (mode === 'piral') return '/piral?' + query;
  query.set('mode', mode);
  return '/?' + query;
}

export function context(project: Project, signal: AbortSignal): PanelContext {
  return {
    project: project.name,
    async run(action) {
      const result = await fetch('/api/backups/' + project.id, {
        method: action === 'list' ? 'GET' : 'POST',
        signal,
      });
      if (!result.ok) throw new Error('Das Backup ist in diesem Projekt nicht verfügbar.');
      return result.json();
    },
  };
}

export function releaseLabel(release: Release): string {
  return release === '2.0.0' ? 'Aufbewahrung 30 Tage' : 'Aufbewahrung 7 Tage';
}

export type BackupDeclaration = {
  schema: 1;
  version: Release;
  heading: string;
  description: string;
  action: { name: 'create'; label: string };
  list: { source: 'backups'; label: string; status: string };
};

export function backupDeclaration(version: Release): BackupDeclaration {
  return {
    schema: 1,
    version,
    heading: 'Backups für {project}',
    description: releaseLabel(version),
    action: { name: 'create', label: 'Backup erstellen' },
    list: { source: 'backups', label: 'Gesicherte Stände', status: 'Gesichert' },
  };
}
