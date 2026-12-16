<script lang="ts">
	import { onMount } from 'svelte';
	const groups = [
		['Brand', ['ink', 'teal', 'teal-700', 'teal-50']],
		['Surfaces', ['canvas', 'bg', 'surface', 'border']],
		['Text', ['text', 'text-muted', 'on-ink']],
		['Status', ['success', 'success-50', 'warning', 'warning-50', 'danger', 'danger-50']],
		['Illustration', ['platform-top', 'platform-right', 'platform-left']]
	] as const;
	let board: HTMLDivElement;
	let values = $state<Record<string, string>>({});
	onMount(() => {
		for (const panel of board.querySelectorAll<HTMLElement>('[data-spitzli-theme]')) {
			const style = getComputedStyle(panel);
			for (const [, names] of groups)
				for (const name of names) {
					values[panel.dataset.spitzliTheme + '-' + name] = style
						.getPropertyValue('--sz-' + name)
						.trim()
						.toUpperCase();
				}
		}
	});
</script>

<h1>Colors</h1>
<div class="board" bind:this={board}>
	{#each ['light', 'dark'] as mode (mode)}
		<section data-spitzli-theme={mode}>
			<h2>{mode === 'light' ? 'Light' : 'Dark'}</h2>
			{#each groups as [group, names] (group)}
				<h3>{group}</h3>
				<div class="swatches">
					{#each names as name (name)}
						<div>
							<div class="sample" style:background={'var(--sz-' + name + ')'}></div>
							<strong>{name}</strong>
							<code>{values[mode + '-' + name] ?? ''}</code>
						</div>
					{/each}
				</div>
			{/each}
		</section>
	{/each}
</div>

<style>
	h1 {
		font: var(--sz-section);
		margin-bottom: 16px;
	}
	.board {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 732px), 1fr));
		gap: 24px;
		max-width: 1488px;
	}
	section {
		background: var(--sz-bg);
		color: var(--sz-text);
		border: 1px solid var(--sz-border);
		border-radius: 12px;
		padding: 24px;
	}
	h2 {
		font: var(--sz-body-strong);
	}
	h3 {
		margin: 20px 0 10px;
		font: var(--sz-caption);
		color: var(--sz-text-muted);
	}
	.swatches {
		display: grid;
		grid-template-columns: repeat(auto-fit, 96px);
		gap: 12px;
	}
	.sample {
		height: 56px;
		border: 1px solid var(--sz-border);
		border-radius: 8px;
	}
	strong,
	code {
		display: block;
		margin-top: 6px;
		white-space: nowrap;
	}
	strong {
		font: var(--sz-small-strong);
	}
	code {
		font: var(--sz-mono);
		color: var(--sz-text-muted);
	}
</style>
