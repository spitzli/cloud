<svelte:head>
  <title>Workspaces · Spitzli Cloud</title>
</svelte:head>

<h1 class="spitzli-heading">Workspaces</h1>
<section class="spitzli-card spitzli-stack" aria-label="Workspaces">
  <p class="spitzli-muted">Workspace data is unavailable in this development console.</p>
</section>

{#if import.meta.env.DEV && import.meta.env.VITE_PLUGIN_ORIGIN}
  <a class="lab" href={import.meta.env.VITE_PLUGIN_EXAMPLE ? '/lab/preview' : '/lab'}>Open the local plugin lab →</a>
{/if}

<style>
  .lab { color: var(--spitzli-accent); text-underline-offset: .25rem; }
</style>
