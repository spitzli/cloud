<script module lang="ts">
	import { expect } from 'storybook/test';
	import preview from '../../.storybook/preview';
	import { consoleIcons, Icon } from '@spitzli/ui';
	const { Story } = preview.meta({
		component: Icon,
		tags: ['autodocs'],
		args: { name: 'overview' },
		argTypes: { name: { control: 'select', options: consoleIcons } }
	});
</script>

<Story name="Default" />
<Story
	name="Library"
	play={async ({ canvas }) => {
		for (const name of consoleIcons) {
			await expect(canvas.getByText(name)).toBeVisible();
		}
	}}
>
	{#snippet template()}
		<div class="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-3">
			{#each consoleIcons as name (name)}
				<div class="flex items-center gap-3 rounded-lg border p-4 text-xs">
					<Icon {name} />{name}
				</div>
			{/each}
		</div>
	{/snippet}
</Story>
