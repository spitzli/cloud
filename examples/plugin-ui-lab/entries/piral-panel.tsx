import * as React from 'react';
import { useEffect, useState } from 'react';
import type { PiletApi } from 'piral-core';
import { context, projects, releaseLabel } from '../src/lib/lab';
import type { Action, Backup, Release } from '../src/lib/lab';

export function setupPage(release: Release) {
  return (api: PiletApi) => {
    const project = projects.find(project => project.id === api.meta.config.project);
    if (!project?.enabled) throw new Error('Das Backup-Plugin ist hier nicht installiert.');

    function BackupPanel() {
      const [backups, setBackups] = useState<Backup[]>([]);
      const [pending, setPending] = useState(true);
      const [error, setError] = useState('');
      const [abort] = useState(() => new AbortController());
      const current = context(project!, abort.signal);

      async function run(action: Action) {
        setPending(true);
        setError('');
        try {
          const result = await current.run(action);
          if (!abort.signal.aborted) setBackups(result);
        } catch (reason) {
          if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : 'Backups konnten nicht geladen werden.');
        } finally {
          if (!abort.signal.aborted) setPending(false);
        }
      }

      useEffect(() => {
        void run('list');
        return () => abort.abort();
      }, []);

      return <section className="backup-panel" aria-label="Backup-Plugin" data-panel-version={release} aria-busy={pending}>
        <header className="panel-header">
          <div><h2>Backups für {project!.name}</h2><p>{releaseLabel(release)}</p></div>
          <button className="primary" type="button" onClick={() => run('create')} disabled={pending}>Backup erstellen</button>
        </header>
        {error && <p role="alert">{error}</p>}
        {pending && !backups.length ? <p role="status">Backups werden geladen …</p> :
          <ul className="backups" aria-label="Gesicherte Stände">
            {backups.map(backup => <li key={backup.name}>
              <div><strong>{backup.name}</strong><time dateTime={backup.createdAt}>{backup.createdAt.slice(0, 10)}</time></div>
              <span className="complete">Gesichert</span>
            </li>)}
          </ul>}
      </section>;
    }

    api.registerPage('/piral', BackupPanel);
  };
}
