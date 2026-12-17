<script lang="ts">
  import Icon from './Icon.svelte';
  import type { ProjectRowProps } from './types';

  let { project, onclick }: ProjectRowProps = $props();
</script>

<a class="sz-project-row" href={project.href} {onclick}>
  <span class="sz-tile" aria-hidden="true">{project.name.slice(0, 1).toUpperCase()}</span>
  <span class="sz-row-label">
    <strong>{project.name}</strong>
    <small>{project.address || 'No public address'}</small>
  </span>
  <span class="sz-counts">
    <span><Icon name="app" />{project.apps}<span class="sz-sr"> applications</span></span>
    <span><Icon name="database" />{project.databases}<span class="sz-sr"> databases</span></span>
  </span>
  <span class="sz-build-state" data-state={project.status}>
    {#if project.status !== 'idle'}
      <span class="sz-build-dot"></span>
      {project.status === 'failed' ? 'Build failed' : 'Building'}
    {:else}
      {project.lastBuild}
    {/if}
  </span>
  <Icon name="chevron-row" />
</a>
