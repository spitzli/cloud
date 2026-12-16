<script lang="ts">
  import type { TabProps } from './types';
  let { active, children, class: className, ...attributes }: TabProps = $props();
</script>

<a {...attributes} class={['sz-tab', className]} aria-current={active ? 'page' : undefined}>
  {@render children?.()}
</a>
