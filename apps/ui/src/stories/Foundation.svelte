<script lang="ts">
	import { Button } from '#lib/components/ui/button/index.js';
	/** Technical integration fixture, not a product screen or final visual design. */
	let {
		label = 'Run interaction',
		disabled = false,
		dark = false,
		variant = 'default',
		onclick
	}: {
		label?: string;
		disabled?: boolean;
		dark?: boolean;
		variant?: 'default' | 'outline' | 'secondary' | 'ghost' | 'destructive' | 'link';
		onclick?: () => void;
	} = $props();
	let count = $state(0);
</script>

<section class:dark class="rounded-xl bg-background p-8 text-foreground" aria-label="UI foundation">
	<h1 class="mb-2 text-xl font-semibold">Spitzli UI workbench</h1>
	<p class="mb-6 text-sm text-muted-foreground">SvelteKit · Tailwind · shadcn-svelte</p>
	<Button
		{disabled}
		{variant}
		onclick={() => {
			count += 1;
			onclick?.();
		}}
	>
		{label}
	</Button>
	<p role="status" class="mt-4 text-sm">Interactions: {count}</p>
</section>
