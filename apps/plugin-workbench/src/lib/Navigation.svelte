<script lang="ts">
  import { title, type State } from '../../../../tools/plugin-dev/panel.js';
  import type de from '../../../../tools/plugin-dev/de.json';
  let {
    state: info,
    search = $bindable(),
    tr,
    disabled,
  }: {
    state?: State;
    search: string;
    tr: (s: keyof typeof de) => string;
    disabled: boolean;
  } = $props();
  let open = $state(false);
  const query = $derived(search.toLowerCase().trim());
  const sections = $derived.by(() => {
    const groups = [
      { label: tr('Plugins'), kind: 0 },
      { label: tr('Additional providers'), kind: 1 },
      { label: tr('Other contracts'), kind: 2 },
    ];
    return groups
      .map((g) => ({
        ...g,
        items: (info?.entries ?? [])
          .filter(
            (entry) =>
              (entry.repo ? (entry.id === entry.repo ? 0 : 1) : 2) === g.kind &&
              (title(entry.id) + ' ' + entry.id).toLowerCase().includes(query),
          )
          .sort((a, b) => a.id.localeCompare(b.id)),
      }))
      .filter((g) => g.items.length);
  });
  function href(id: string) {
    const url = new URL(location.href);
    url.searchParams.set('plugin', id);
    url.searchParams.delete('method');
    return url.href;
  }
</script>

<aside>
  <div class="brand">
    <svg
      viewBox="0 0 32 32"
      fill="none"
      stroke="currentColor"
      stroke-width="2.4"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3 23 14 4l5 8-6 11ZM16 27l7-13 7 13Z" />
    </svg>
    <span>{tr('Plugin sandbox')}</span>
    <button id="navigation" aria-expanded={open} aria-controls="browse" onclick={() => (open = !open)}>
      {tr('Plugins')}
    </button>
  </div>
  <div id="browse" data-open={open ? '' : undefined}>
    <input
      type="search"
      id="search"
      aria-label={tr('Search plugins')}
      placeholder={tr('Search plugins')}
      bind:value={search}
      {disabled}
    />
    <nav id="plugins">
      {#each sections as group (group.kind)}
        <details open={group.kind === 0 || !!query || group.items.some((e) => e.id === info?.key)}>
          <summary>{group.label} · {group.items.length}</summary>
          {#each group.items as entry (entry.id)}
            <a
              href={href(entry.id)}
              data-plugin={entry.id}
              aria-current={entry.id === info?.key ? 'page' : undefined}
            >
              {title(entry.id)}
              <span>
                {entry.private
                  ? tr('Private')
                  : entry.sdk && entry.kind !== 'action'
                    ? 'RPC'
                    : entry.kind === 'ui'
                      ? 'UI'
                      : tr('Local')}
              </span>
            </a>
          {/each}
        </details>
      {:else}
        {#if info}{tr('No matches')}{/if}
      {/each}
    </nav>
  </div>
</aside>
