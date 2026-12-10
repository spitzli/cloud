import * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createInstance, Piral, SetRoute } from 'piral-core';
import type { ReactNode } from 'react';
import { catalog, loadESMPilet, piralEntry } from '../src/lib/catalog';
import { link, modes, projects, releases, selection } from '../src/lib/lab';
import type { Selection } from '../src/lib/lab';

function Shell() {
  const [current, setCurrent] = useState(selection);
  const piralMode = modes.find(mode => mode.id === 'piral')!;
  const instance = useMemo(() => createInstance({
    requestPilets: async () => current.project.enabled ? [piralEntry((await catalog(current)).piral)] : [],
    loadPilet: loadESMPilet,
  }), [current]);

  useEffect(() => {
    history.replaceState(history.state, '', link(current));
  }, [current]);

  function choose(next: Selection) {
    setCurrent(next);
  }
  function Layout({ children }: { children?: ReactNode }) {
    return <div className="shell">
      <aside className="sidebar">
        <a className="brand" href="/">Spitzli <span>Plugin-Labor</span></a>
        <nav aria-label="Prototypen">
          {modes.map(mode => <a key={mode.id} href={link({ ...current, mode: mode.id })}
            aria-current={mode.id === 'piral' ? 'page' : undefined}>{mode.label}</a>)}
        </nav>
      </aside>
      <main>
        <header className="lab-header"><h1>{piralMode.label}</h1><p>{piralMode.summary}</p></header>
        <div className="controls">
          <label>Projekt<select value={current.project.id} onChange={event => {
            const project = projects.find(project => project.id === event.currentTarget.value);
            if (project) choose({ ...current, project });
          }}>
            {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select></label>
          <label>Plugin-Version<select value={current.release} onChange={event => {
            const release = releases.find(release => release === event.currentTarget.value);
            if (release) choose({ ...current, release });
          }}>
            {releases.map(release => <option key={release} value={release}>{release}</option>)}
          </select></label>
        </div>
        {children}
      </main>
    </div>;
  }
  instance.context.setComponent('Layout', Layout);
  const key = current.project.id + '/' + current.release;
  return <Piral instance={instance} key={key}>
    {current.project.enabled ? null : <SetRoute path="/piral" component={() =>
      <p className="empty">Im Projekt <strong>{current.project.name}</strong> ist das Backup-Plugin nicht installiert.</p>} />}
  </Piral>;
}

createRoot(document.getElementById('app')!).render(<Shell />);
