<script lang="ts">
  import type { IconProps } from './types';
  let { name }: IconProps = $props();
</script>

<span aria-hidden="true" class="sz-icon" data-icon={name}></span>
