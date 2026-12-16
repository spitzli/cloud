<script lang="ts">
  import PluginButton from './PluginButton.svelte';
  import type { ButtonProps } from './types';

  let { variant = 'primary', loading, disabled, class: className, ...props }: ButtonProps = $props();
</script>

<PluginButton
  {...props}
  class={['sz-button', className]}
  data-variant={variant}
  aria-busy={loading || undefined}
  disabled={disabled || loading}
/>
