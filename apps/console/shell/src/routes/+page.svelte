<script lang="ts">
  import type { PageModel } from '../model.js';
  let { data }: { data: PageModel } = $props();

  function current(href: string) {
    if (data.path === href) return 'page';
    if (href === '/account' || !data.path.startsWith(href + '/')) return undefined;
    const deeper = data.links.some(([other]) => other.length > href.length && (data.path === other || data.path.startsWith(other + '/')));
    return deeper ? undefined : 'location';
  }
</script>

{#snippet icon(name: string)}
  <span aria-hidden="true" class="sz-icon" data-icon={name}></span>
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
        <nav class="sidebar" aria-label={data.copy.navigation}>
          {#each data.links as [href, glyph, label] (href)}
            <a class="sz-nav-item" {href} aria-current={current(href)}>{@render icon(glyph)}{label}</a>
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
