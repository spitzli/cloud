<script lang="ts">
  import metadata from '../../plugin.json';
  import { UI_STYLES } from '@spitzli/ui/styles';
  let { children } = $props();
</script>

<svelte:head>
  <title>{metadata.title}</title>
  {#if import.meta.env.DEV}
    {@html `<style>${UI_STYLES}</style>`}
  {/if}
</svelte:head>

{@render children()}
