<script module lang="ts">
	import preview from '../../.storybook/preview';
	import { AlertRow } from '@spitzli/ui';
	import { expect, fn } from 'storybook/test';
	const { Story } = preview.meta({
		component: AlertRow,
		tags: ['autodocs'],
		args: { href: '#alert', onclick: fn() }
	});
</script>

<Story
	name="Warning"
	args={{
		tone: 'warning',
		title: 'acme.dev isn’t verified',
		detail: 'Add the TXT record to your DNS'
	}}
/>
<Story
	name="Build failed"
	args={{ tone: 'danger', title: 'site failed to build', detail: 'Marketing · 3 hours ago' }}
	play={async ({ canvas, userEvent, args }) => {
		await userEvent.click(canvas.getByRole('link'));
		await expect(args.onclick).toHaveBeenCalledOnce();
	}}
/>
