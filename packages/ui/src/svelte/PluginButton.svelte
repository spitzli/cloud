<script lang="ts">
  import type { HTMLButtonAttributes } from 'svelte/elements';

  let { children, class: className, ...attributes }: HTMLButtonAttributes = $props();
</script>

<button type="button" class={['spitzli-button', className]} {...attributes}>
  {@render children?.()}
</button>
