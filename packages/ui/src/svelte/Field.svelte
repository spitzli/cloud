<script lang="ts">
  import type { FieldProps } from './types';

  const id = $props.id();
  let {
    label, name, value = $bindable(''), placeholder, hint, error, options,
    disabled, required, oninput
  }: FieldProps = $props();
  const attributes = $derived({
    id, name, disabled, required,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': error || hint ? id + '-message' : undefined
  });
</script>

<div class="sz-field">
  <label for={id}>{label}</label>
  {#if options}
    <div class="sz-select">
      <select {...attributes} bind:value onchange={(event) => oninput?.(event.currentTarget.value)}>
        {#if placeholder}<option value="" disabled>{placeholder}</option>{/if}
        {#each options as option (option.value)}
          <option value={option.value}>{option.label}</option>
        {/each}
      </select>
    </div>
  {:else}
    <input {...attributes} {placeholder} bind:value oninput={(event) => oninput?.(event.currentTarget.value)} />
  {/if}
  {#if error || hint}
    <small id={id + '-message'} role={error ? 'alert' : undefined}>{error || hint}</small>
  {/if}
</div>
