<script lang="ts">
  import { onMount, type Component } from 'svelte';

  const origin = import.meta.env.DEV ? import.meta.env.VITE_PLUGIN_ORIGIN : undefined;
  const id = import.meta.env.DEV ? import.meta.env.VITE_PLUGIN_EXAMPLE : undefined;
  const previews = import.meta.env.DEV
    ? import.meta.glob<{ default: Component<{origin:string;revision:number}> }>('/lab/*/Preview.svelte')
    : {};
  const load = id && /^[a-z][a-z0-9-]+$/.test(id) ? previews['/lab/' + id + '/Preview.svelte'] : undefined;
  const enabled = origin && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) && load;
  let revision = $state(0);
  let status = $state('Connecting…');
  let error = $state('');
  onMount(() => {
    if (!enabled) return;
    let disconnected = false;
    let last: number | undefined;
    const stream = new EventSource(origin+'/p/'+id+'/__watch');
    stream.onmessage = event => {
      const data = JSON.parse(event.data) as {phase:string;message:string;revision:number;kind:string};
      error = data.phase === 'error' ? data.message : '';
      status = data.phase === 'building' ? 'Updating…' : 'Watching';
      if (data.phase === 'ready') {
        if (disconnected || (last !== undefined && last !== data.revision && data.kind !== 'panel')) revision++;
        disconnected = false;
        last = data.revision;
      }
    };
    stream.onerror = () => { disconnected = true; status = 'Reconnecting…' };
    return () => stream.close();
  });
</script>

<svelte:head><title>Plugin preview · Spitzli Cloud</title></svelte:head>
{#if enabled}
  <h1 class="spitzli-heading">{id}</h1>
  <a href={origin + '/?plugin=' + id} target="_blank" rel="noreferrer">Open workbench ↗</a>
  {#if error}<p role="alert">{error}</p>{:else}<span class="spitzli-muted">{status}</span>{/if}
  {#await enabled() then module}
    <module.default {origin} {revision} />
  {:catch cause}
    <p role="alert">{String(cause)}</p>
  {/await}
  <p class="spitzli-muted">Edit <code>lab/{id}/Preview.svelte</code> and <code>fixture.ts</code> in the Console UI.</p>
{:else}
  <p>Start a local preview with <code>bun run plugin:lab stripe</code>.</p>
{/if}
