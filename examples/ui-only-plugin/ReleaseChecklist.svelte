<script lang="ts">
  import { onMount } from 'svelte';
  import { connectPlugin } from '@spitzli/ui';
  import { PluginButton } from '@spitzli/ui/svelte';

  const steps = [
    'Check the deployment configuration',
    'Review the latest build',
    'Confirm the app is reachable',
  ];
  let checked = $state(steps.map(() => false));
  let connected = $state(false);
  const completed = $derived(checked.filter(Boolean).length);

  onMount(() => {
    const params = new URLSearchParams(location.search);
    return connectPlugin(params.get('parent') ?? '', params.get('channel') ?? '', () => {
      connected = true;
    });
  });
</script>

<h1 class="spitzli-heading">Release checklist</h1>
<p class="spitzli-muted">
  {connected ? 'Current project connected.' : 'Open this tool in a Spitzli project.'}
</p>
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
