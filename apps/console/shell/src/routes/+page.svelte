<script lang="ts">
  import type { PageModel, NavItem } from '../model.js';
  let { data }: { data: PageModel } = $props();

  const active = $derived(data.links.flatMap(node => Array.isArray(node) ? [node] : node.children)
    .filter(([href]) => data.path === href || (href !== '/' && href !== '/account' && data.path.startsWith(href + '/')))
    .sort(([a],[b]) => b.length - a.length)[0]);
</script>

{#snippet icon(name: string)}
  {#if ['hetzner', 'cloudflare', 'stripe', 'zitadel'].includes(name)}
    <span class="provider-mark" data-provider={name} aria-hidden="true"></span>
  {:else}
    <span aria-hidden="true" class="sz-icon" data-icon={name}></span>
  {/if}
{/snippet}

{#snippet link(item: NavItem)}
  <a class="sz-nav-item" href={item[0]} aria-current={item === active ? (data.path === item[0] ? 'page' : 'location') : undefined}>
    {@render icon(item[1])}{item[2]}
  </a>
{/snippet}

{#snippet brand()}
  <a class="brand" href={data.home}>{@html data.wordmark}</a>
{/snippet}

{#snippet signOut()}
  {#if data.options.logout}
    <form method="post" action="/logout">
      {#if data.options.logout !== true}
        <input type="hidden" name="csrf" value={data.options.logout.csrf} />
      {/if}
      <button type="submit" class="secondary">{data.copy.signOut}</button>
    </form>
  {/if}
{/snippet}

{#snippet heading()}
  <h1>{data.title}</h1>
{/snippet}

{#snippet body()}
  {#if data.options.refresh || data.options.action || data.options.primary}
    <div class="page-heading">
      {@render heading()}
      <div class="page-actions">
        {#if data.options.refresh}
          <!-- svelte-ignore a11y_consider_explicit_label (copy.js assigns its localized text before displaying it) -->
          <button hidden type="button" class="secondary" data-refresh={data.options.refresh}></button>
        {/if}
        {#if data.options.action}
          <a class="sz-button" data-drawer-link="" data-variant="primary" href={data.options.action.href}>
            {@render icon('plus')}{data.options.action.label}
          </a>
        {/if}
      </div>
    </div>
  {:else}
    {@render heading()}
  {/if}
  {@html data.content}
{/snippet}

<a class="skip" href="#content">{data.copy.skip}</a>
{#if data.path === '/' && !data.error}
  <div class={data.branded ? 'entry custom' : 'entry'}>
    <header>
      {@render brand()}
      {#if !data.branded}
        <div class="hub"></div>
        <p>{data.copy.headline}<br /><span>{data.copy.subline}</span></p>
      {/if}
    </header>
    <main id="content"><div>{@render body()}</div></main>
  </div>
{:else}
  <div class="shell">
    <div class="rail">
      <div class="rail-content">
        {@render brand()}
        {#if data.operator}
          <input class="mobile-nav-switch" type="checkbox" id="toggle-nav" aria-controls="operator-nav" />
          <label class="mobile-nav-button" for="toggle-nav"><span aria-hidden="true"></span>{data.copy.menu}</label>
        {/if}
        <nav class="sidebar" id={data.operator ? 'operator-nav' : undefined} aria-label={data.copy.navigation}>
          {#each data.links as node}
            {#if Array.isArray(node)}
              {@render link(node)}
            {:else}
              <details class="nav-group" data-nav-group={node.key} open={!!active && node.children.includes(active)}>
                <summary class="sz-nav-item">{@render icon(node.glyph)}{node.label}</summary>
                <div class="nav-children">
                  {#each node.children as child}
                    {@render link(child)}
                  {/each}
                </div>
              </details>
            {/if}
          {/each}
        </nav>
      </div>
    </div>
    {#if data.options.parent}
      <header>
        <a class="area back" href={data.options.parent.href}>{@render icon('chevron-row')}{data.options.parent.label}</a>{@render signOut()}
      </header>
    {:else}
      <header>
        <a class="area" href={data.home}>{@render icon(data.operator ? 'settings' : 'profile')}{data.copy.area}</a>{@render signOut()}
      </header>
    {/if}
    <main id="content" class={data.error ? 'error' : undefined}>{@render body()}</main>
  </div>
{/if}
