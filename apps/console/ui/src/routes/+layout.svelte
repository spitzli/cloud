<script lang="ts">
  import { UI_STYLES } from '@spitzli/ui/styles';

  let { children } = $props();
</script>

<svelte:head>
  {@html `<style>${UI_STYLES}</style>`}
</svelte:head>

<header>Spitzli Cloud</header>
<main class="spitzli-plugin spitzli-stack">
  {@render children()}
</main>

<style>
  header {
    border-bottom: 1px solid var(--spitzli-border);
    font-weight: 650;
    padding: 1rem clamp(1rem, 3vw, 2rem);
  }
</style>
