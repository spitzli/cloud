<script lang="ts">
  import Button from './Button.svelte';
  import Icon from './Icon.svelte';
  import ProjectRow from './ProjectRow.svelte';
  import type { ProjectListProps } from './types';

  let {
    projects,
    searchable = true,
    query = $bindable(''),
    onselect,
    oncreate,
    onguide,
    loading = false,
  }: ProjectListProps = $props();
  let order = $state('last');
  let search = $state<HTMLInputElement>();
  const filter = $derived(searchable ? query.toLowerCase().trim() : '');
  const rows = $derived.by(() => {
    const matches = projects.filter((p) =>
      [p.name, p.address].some((text) => text?.toLowerCase().includes(filter))
    );
    return order === 'name' && searchable
      ? matches.sort((a, b) => a.name.localeCompare(b.name))
      : matches;
  });
</script>

<div class="sz-projects" aria-busy={loading}>
  {#if searchable && projects.length}
    <div class="sz-toolbar">
      <label>
        <Icon name="search-small" />
        <input
          bind:this={search}
          type="search"
          aria-label="Search projects"
          placeholder="Search projects"
          bind:value={query}
        />
      </label>
      <label>
        Sort by
        <select aria-label="Sort projects by" bind:value={order}>
          <option value="last">Last build</option>
          <option value="name">Name</option>
        </select>
        <Icon name="sort" />
      </label>
    </div>
  {/if}
  <div class="sz-panel">
    {#if loading}
      <span class="sz-sr" role="status">Loading projects</span>
      {#each [1, 2, 3, 4] as index (index)}
        <div class="sz-skeleton" aria-hidden="true"><i></i><i></i><i></i></div>
      {/each}
    {:else if rows.length}
      {#each rows as project (project.href)}
        <ProjectRow
          {project}
          onclick={onselect
            ? (event) => {
                if (
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey ||
                  event.button !== 0
                )
                  return;
                event.preventDefault();
                onselect?.(project);
              }
            : undefined}
        />
      {/each}
    {:else if projects.length}
      <div class="sz-empty">
        <div class="sz-illustration" data-empty="search"></div>
        <h2 aria-live="polite">No projects match “{query}”</h2>
        <p>Check the spelling, or search by project name or address.</p>
        <Button
          variant="secondary"
          onclick={() => {
            query = '';
            search?.focus();
          }}
        >
          Clear search
        </Button>
      </div>
    {:else}
      <div class="sz-empty">
        <div class="sz-illustration"></div>
        <h2>No projects yet</h2>
        <p>
          A project groups the apps and databases of one product. Create one to deploy your first app.
        </p>
        <div>
          {#if oncreate}<Button onclick={oncreate}><Icon name="plus" />New project</Button>{/if}
          {#if onguide}<Button variant="secondary" onclick={onguide}>Read the guide</Button>{/if}
        </div>
      </div>
    {/if}
  </div>
</div>
