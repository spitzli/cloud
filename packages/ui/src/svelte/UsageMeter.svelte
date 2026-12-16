<script lang="ts">
  import type { UsageMeterProps } from './types';

  let { label, value, limit, unit = '', tone = 'normal' }: UsageMeterProps = $props();
  const fraction = $derived(limit > 0 ? Math.max(0, Math.min(1, value / limit)) : 0);
  const description = $derived(
    (limit > 0 ? value + ' of ' + limit : String(value)) + (unit ? ' ' + unit : '')
  );
</script>

<div class="sz-meter" data-tone={tone}>
  <div><span>{label}</span><span>{description}</span></div>
  {#if limit > 0}
    <div
      role="meter"
      aria-label={label}
      aria-valuemin="0"
      aria-valuemax={limit}
      aria-valuenow={Math.max(0, Math.min(value, limit))}
      aria-valuetext={description}
    >
      <span style:width={fraction * 100 + '%'}></span>
    </div>
  {/if}
</div>
