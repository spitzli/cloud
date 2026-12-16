<script lang="ts">
  import Icon from './Icon.svelte';
  import type { SidebarItemProps } from './types';

  let { icon, label, active, href, onclick }: SidebarItemProps = $props();
</script>

<a class="sz-nav-item" {href} {onclick} aria-current={active ? 'page' : undefined}>
  <Icon name={icon} />
  <span>{label}</span>
</a>
