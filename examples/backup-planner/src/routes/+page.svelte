<script lang="ts">
  import { onMount } from 'svelte';
  import { PluginButton } from '@spitzli/ui';
  import { connectPlugin } from '@spitzli/ui/plugin';
  import metadata from '../../plugin.json';
  import { estimate, maxDays, maxGiB, type Plan } from '../lib/retention';

  const defaults: Plan = { snapshot: 16, days: 30, capacity: 512, mirror: false };
  let plan = $state({ ...defaults });
  let context = $state('Waiting for project context…');
  const result = $derived(estimate(plan));
  const format = new Intl.NumberFormat('en').format;

  onMount(() => {
    if (import.meta.env.DEV && window.parent === window) {
      context = 'Local preview · Synthetic project 42';
      return;
    }
    const params = new URLSearchParams(location.search);
    return connectPlugin(params.get('parent') ?? '', params.get('channel') ?? '', ({ project }) => {
      context = 'Project ' + project.id;
    });
  });
</script>

<h1 class="spitzli-heading">{metadata.title}</h1>
<p class="spitzli-muted">{context} · Local estimate only</p>
<section class="spitzli-card spitzli-stack">
  <h2 class="spitzli-heading">Daily full backups</h2>
  <label class="spitzli-stack">
    Size of one backup (GiB)
    <input type="number" min="1" max={maxGiB} required bind:value={plan.snapshot} />
  </label>
  <label class="spitzli-stack">
    Retention (days)
    <input type="number" min="1" max={maxDays} required bind:value={plan.days} />
  </label>
  <label class="spitzli-stack">
    Total storage budget (GiB)
    <input type="number" min="1" max={maxGiB} required bind:value={plan.capacity} />
  </label>
  <label class="spitzli-check">
    <input type="checkbox" bind:checked={plan.mirror} />
    Count a second copy of every backup
  </label>
  <PluginButton onclick={() => plan = { ...defaults }}>Reset example</PluginButton>
</section>
<section class="spitzli-card spitzli-stack" aria-live="polite">
  <h2 class="spitzli-heading">Storage estimate</h2>
  {#if result}
    <p><strong>{format(result.required)} GiB required</strong> · {format(Math.abs(result.remaining))} GiB
      {result.remaining < 0 ? 'over budget' : 'free'}</p>
    <p>The budget covers {format(result.fits)} full {result.fits === 1 ? 'day' : 'days'}.</p>
    <p class="spitzli-muted">Assumes a constant backup size. Excludes compression, growth and temporary files.</p>
  {:else}
    <p role="alert">Use whole numbers from 1 to {format(maxGiB)} GiB and 1 to {format(maxDays)} days.</p>
  {/if}
</section>
