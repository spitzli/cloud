<script module lang="ts">
	import preview from '../../.storybook/preview';
	import { SidebarItem } from '@spitzli/ui';
	import { expect, fn } from 'storybook/test';
	const { Story } = preview.meta({
		component: SidebarItem,
		tags: ['autodocs'],
		args: { label: 'Overview', icon: 'overview', href: '#overview', onclick: fn() }
	});
</script>

<Story
	name="Default"
	play={async ({ canvas, userEvent, args }) => {
		const link = canvas.getByRole('link', { name: 'Overview' });
		link.focus();
		await userEvent.keyboard('{Enter}');
		await expect(args.onclick).toHaveBeenCalledOnce();
	}}
/>
<Story name="Active" args={{ active: true }} />
