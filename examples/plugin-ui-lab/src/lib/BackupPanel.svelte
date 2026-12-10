<script lang="ts">
  import { onMount } from 'svelte';
  import type { Backup, BackupDeclaration, PanelContext } from './lab';

  let { context, declaration }: { context: PanelContext; declaration: BackupDeclaration } = $props();
  let backups = $state<Backup[]>([]);
  let pending = $state(true);
  let error = $state('');
  let live = true;
  onMount(() => {
    void run('list');
    return () => { live = false; };
  });

  async function run(action: 'list' | 'create') {
    pending = true;
    error = '';
    try {
      const result = await context.run(action);
      if (live) backups = result;
    } catch (reason) {
      if (live) error = reason instanceof Error ? reason.message : 'Backups konnten nicht geladen werden.';
    } finally {
      if (live) pending = false;
    }
  }
</script>

<section class="backup-panel" aria-label="Backup-Plugin" data-panel-version={declaration.version} aria-busy={pending}>
  <header class="panel-header">
    <div>
      <h2>{declaration.heading.replace('{project}', context.project)}</h2>
      <p>{declaration.description}</p>
    </div>
    <button class="primary" onclick={() => run(declaration.action.name)} disabled={pending}>{declaration.action.label}</button>
  </header>
  {#if error}
    <p role="alert">{error}</p>
  {/if}
  {#if pending && !backups.length}
    <p role="status">Backups werden geladen …</p>
  {:else}
    <ul class="backups" aria-label={declaration.list.label}>
      {#each backups as backup (backup.name)}
        <li>
          <div><strong>{backup.name}</strong><time datetime={backup.createdAt}>{backup.createdAt.slice(0, 10)}</time></div>
          <span class="complete">{declaration.list.status}</span>
        </li>
      {/each}
    </ul>
  {/if}
</section>
