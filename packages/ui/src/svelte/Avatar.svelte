<script lang="ts">
  import type { AvatarProps } from './types';
  let { initials, name }: AvatarProps = $props();
</script>

<span class="sz-avatar" role="img" aria-label={name}>{initials}</span>
