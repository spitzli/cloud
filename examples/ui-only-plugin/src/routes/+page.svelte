<script lang="ts">
  import metadata from '../../plugin.json';
  import { onMount } from 'svelte';
  import { connectPlugin } from '@spitzli/ui/plugin';
  import { PluginButton } from '@spitzli/ui';

  const steps = [
    'Check the deployment configuration',
    'Review the latest build',
    'Confirm the app is reachable',
  ];
  const previewOnly = import.meta.env.DEV && typeof window !== 'undefined' && window.parent === window;
  const previous = previewOnly ? import.meta.hot?.data.checklist as boolean[] | undefined : undefined;
  let checked = $state(steps.map((_, index) => previous?.[index] === true));
  if (import.meta.hot && previewOnly) {
    const data = import.meta.hot.data;
    $effect(() => { data.checklist = [...checked]; });
  }
  let context = $state('Open this tool in a Spitzli project.');
  const completed = $derived(checked.filter(Boolean).length);

  onMount(() => {
    if (import.meta.env.DEV && window.parent === window) {
      context = 'Local preview · Synthetic project 42';
      return;
    }
    const params = new URLSearchParams(location.search);
    return connectPlugin(params.get('parent') ?? '', params.get('channel') ?? '', () => {
      context = 'Current project connected.';
    });
  });
</script>

<h1 class="spitzli-heading">{metadata.title}</h1>
<p class="spitzli-muted">{context}</p>
<div class="spitzli-card spitzli-stack">
  {#each steps as step, index (step)}
    <label class="spitzli-check">
      <input type="checkbox" bind:checked={checked[index]} />
      {step}
    </label>
  {/each}
  <p class="spitzli-muted" role="status">{completed} of {steps.length} complete</p>
  <PluginButton onclick={() => (checked = steps.map(() => false))}>Reset checklist</PluginButton>
</div>
