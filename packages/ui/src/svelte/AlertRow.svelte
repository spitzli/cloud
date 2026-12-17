<script lang="ts">
  import Icon from './Icon.svelte';
  import type { AlertRowProps } from './types';
  let { tone, title, detail, href, onclick }: AlertRowProps = $props();
</script>

<a class="sz-alert-row" {href} {onclick} data-tone={tone}>
  <Icon name={tone === 'danger' ? 'danger-dot' : 'warning-dot'} />
  <span class="sz-row-label"><span>{title}</span><small>{detail}</small></span>
  <Icon name="chevron-row" />
</a>
