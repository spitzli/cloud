<script lang="ts">
  import { enhanceDialog } from '../dialog.js';
  import type { FormDialogProps } from './types.js';

  let { title, mode = 'drawer', cancelLabel, closeLabel, children }: FormDialogProps = $props();

  function mount(node: HTMLDetailsElement) {
    return enhanceDialog(node, cancelLabel, closeLabel);
  }
</script>

<details data-confirm={mode === 'confirm' ? '' : undefined} use:mount>
  <summary>{title}</summary>
  {@render children?.()}
</details>
