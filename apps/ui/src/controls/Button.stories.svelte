<script module lang="ts">
	import { Button } from '@spitzli/ui/svelte';
	import { expect, fn } from 'storybook/test';
	import preview from '../../.storybook/preview';
	const { Story } = preview.meta({
		component: Button,
		tags: ['autodocs'],
		args: { onclick: fn() },
		argTypes: { variant: { control: 'select', options: ['primary', 'secondary', 'ghost'] } }
	});
</script>

<Story
	name="Primary"
	args={{ variant: 'primary' }}
	play={async ({ canvas, userEvent, args }) => {
		const button = canvas.getByRole('button', { name: 'Deploy' });
		button.focus();
		await userEvent.keyboard('{Enter}');
		await expect(args.onclick).toHaveBeenCalledOnce();
	}}
>
	{#snippet template(args)}<Button {...args}>Deploy</Button>{/snippet}
</Story>
<Story name="Secondary" args={{ variant: 'secondary' }}>
	{#snippet template(args)}<Button {...args}>Cancel</Button>{/snippet}
</Story>
<Story name="Ghost" args={{ variant: 'ghost' }}>
	{#snippet template(args)}<Button {...args}>View logs</Button>{/snippet}
</Story>
<Story
	name="Disabled"
	args={{ disabled: true }}
	play={async ({ canvas }) => {
		await expect(canvas.getByRole('button')).toBeDisabled();
	}}
>
	{#snippet template(args)}<Button {...args}>Deploy</Button>{/snippet}
</Story>
<Story
	name="Loading"
	args={{ loading: true }}
	play={async ({ canvas }) => {
		await expect(canvas.getByRole('button')).toHaveAttribute('aria-busy', 'true');
		await expect(canvas.getByRole('button')).toBeDisabled();
	}}
>
	{#snippet template(args)}<Button {...args}>Deploying…</Button>{/snippet}
</Story>
