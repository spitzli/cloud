<script lang="ts">
  import { replaceState } from '$app/navigation';
  import { catalog, declaration } from '../lib/catalog';
  import { context, link, modes, projects, releases, selection } from '../lib/lab';
  import type { Mount, Project, Release } from '../lib/lab';

  let current = $state.raw(selection());
  let target = $state<HTMLDivElement>();
  let status = $state('');
  const mode = $derived(modes.find(mode => mode.id === current.mode)!);

  function choose(project: Project, release: Release) {
    current = { ...current, project, release };
    replaceState(link(current), {});
  }

  $effect(() => {
    const chosen = current;
    if (!target || !chosen.project.enabled) {
      status = '';
      return;
    }
    const container = target;
    const abort = new AbortController();
    const panelContext = context(chosen.project, abort.signal);
    let dispose: ReturnType<Mount> | undefined;
    status = 'Plugin wird geladen …';

    async function open() {
      if (chosen.mode === 'declarative') {
        const [view, { mountDeclaration }] = await Promise.all([
          declaration(chosen, abort.signal),
          import('../lib/mount-declaration'),
        ]);
        if (!abort.signal.aborted) {
          dispose = mountDeclaration(container, panelContext, view);
          status = '';
        }
        return;
      }
      const entry = await catalog(chosen, abort.signal);
      if (chosen.mode === 'luigi') {
        const { mountLuigi } = await import('../lib/mount-luigi');
        if (!abort.signal.aborted) dispose = mountLuigi(container, panelContext, entry.luigi);
      } else if (chosen.mode === 'single-spa') {
        const [{ mountParcel }, { mount }] = await Promise.all([
          import('../lib/mount-parcel'),
          import(/* @vite-ignore */ entry.module) as Promise<{ mount: Mount }>,
        ]);
        if (!abort.signal.aborted) {
          const parcel = mountParcel(container, panelContext, mount);
          dispose = parcel.dispose;
          await parcel.ready;
        }
      } else {
        let mount: Mount;
        if (chosen.mode === 'piral-mount') {
          mount = await (await import('../lib/mount-piral')).loadMountPilet(entry.hybrid);
        } else if (chosen.mode === 'federation') {
          mount = await (await import('../lib/mount-federated')).loadFederatedMount(entry.federation);
        } else {
          mount = (await import(/* @vite-ignore */ entry.module)).mount;
        }
        if (!abort.signal.aborted) dispose = mount(container, panelContext);
      }
      if (!abort.signal.aborted) status = '';
    }

    void open().catch(error => {
      if (!abort.signal.aborted) status = error instanceof Error ? error.message : 'Das Plugin konnte nicht geladen werden.';
    });
    return () => {
      abort.abort();
      void Promise.resolve(dispose?.()).catch(error => console.error('Plugin konnte nicht entfernt werden.', error));
    };
  });
</script>

<svelte:head><title>{mode.label} · Spitzli Plugin-Labor</title></svelte:head>

<div class="shell">
  <aside class="sidebar">
    <a class="brand" href="/">Spitzli <span>Plugin-Labor</span></a>
    <nav aria-label="Prototypen">
      {#each modes as item}
        <a href={link({ ...current, mode: item.id })} aria-current={current.mode === item.id ? 'page' : undefined} data-sveltekit-reload>{item.label}</a>
      {/each}
    </nav>
  </aside>
  <main>
    <header class="lab-header">
      <h1>{mode.label}</h1>
      <p>{mode.summary}</p>
    </header>
    <div class="controls">
      <label>Projekt
        <select value={current.project.id} onchange={event => {
          const project = projects.find(project => project.id === event.currentTarget.value);
          if (project) choose(project, current.release);
        }}>
          {#each projects as project}<option value={project.id}>{project.name}</option>{/each}
        </select>
      </label>
      <label>Plugin-Version
        <select value={current.release} onchange={event => {
          const release = releases.find(release => release === event.currentTarget.value);
          if (release) choose(current.project, release);
        }}>
          {#each releases as release}<option value={release}>{release}</option>{/each}
        </select>
      </label>
    </div>
    {#if !current.project.enabled}
      <p class="empty">Im Projekt <strong>{current.project.name}</strong> ist das Backup-Plugin nicht installiert.</p>
    {/if}
    {#if status}<p class="loading" role="status">{status}</p>{/if}
    <div bind:this={target} class="slot"></div>
  </main>
</div>
