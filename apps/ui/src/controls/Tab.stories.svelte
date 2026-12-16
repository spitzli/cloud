<script module lang="ts">
	import { Tab } from '@spitzli/ui/svelte';
	import { expect } from 'storybook/test';
	import preview from '../../.storybook/preview';
	const { Story } = preview.meta({
		component: Tab,
		tags: ['autodocs'],
		args: { href: '#overview' }
	});
</script>

<Story name="Default">
	{#snippet template(args)}<Tab {...args}>Overview</Tab>{/snippet}
</Story>
<Story
	name="Active"
	args={{ active: true }}
	play={async ({ canvas }) => {
		await expect(canvas.getByRole('link', { name: 'Overview' })).toHaveAttribute(
			'aria-current',
			'page'
		);
	}}
>
	{#snippet template(args)}<Tab {...args}>Overview</Tab>{/snippet}
</Story>
