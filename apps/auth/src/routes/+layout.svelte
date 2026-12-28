<script lang="ts">
  let { children } = $props();
</script>

<main>
  {@render children()}
  <p id="status" role="status"></p>
</main>
