<script lang="ts">
  import type { StatusBadgeProps } from './types';
  let { status }: StatusBadgeProps = $props();
  const labels = { live: 'Live', building: 'Building', failed: 'Failed' };
</script>

<span class="sz-badge" data-status={status}>{labels[status]}</span>
