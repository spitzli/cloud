<script module lang="ts">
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
<Story name="Library">
	<div class="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-3">
		{#each consoleIcons as name (name)}
			<div class="flex items-center gap-3 rounded-lg border p-4 text-xs"><Icon {name} />{name}</div>
		{/each}
	</div>
</Story>
