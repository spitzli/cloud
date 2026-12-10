<script module lang="ts">
	import preview from '../../.storybook/preview';
	import Foundation from './Foundation.svelte';
	import { expect, fn } from 'storybook/test';

	const { Story } = preview.meta({
		component: Foundation,
		tags: ['autodocs'],
		args: { label: 'Run interaction', onclick: fn() },
		argTypes: {
			variant: {
				control: 'select',
				options: ['default', 'outline', 'secondary', 'ghost', 'destructive', 'link']
			}
		}
	});
</script>

<Story
	name="Default"
	play={async ({ canvas, userEvent, args }) => {
		await userEvent.click(canvas.getByRole('button', { name: args.label as string }));
		await expect(canvas.getByRole('status')).toHaveTextContent('Interactions: 1');
		await expect(args.onclick).toHaveBeenCalledOnce();
	}}
/>
<Story
	name="Keyboard"
	play={async ({ canvas, userEvent, args }) => {
		const button = canvas.getByRole('button', { name: args.label as string });
		button.focus();
		await expect(button).toHaveFocus();
		await userEvent.keyboard('{Enter}');
		await expect(canvas.getByRole('status')).toHaveTextContent('Interactions: 1');
		await expect(args.onclick).toHaveBeenCalledOnce();
	}}
/>
<Story
	name="Disabled"
	args={{ disabled: true }}
	play={async ({ canvas, args }) => {
		await expect(canvas.getByRole('button', { name: args.label as string })).toBeDisabled();
		await expect(canvas.getByRole('status')).toHaveTextContent('Interactions: 0');
		await expect(args.onclick).not.toHaveBeenCalled();
	}}
/>
<Story name="Dark" globals={{ theme: 'dark' }} />
<Story name="Light" globals={{ theme: 'light' }} />
<Story name="Outline" args={{ variant: 'outline' }} />
<Story name="Secondary" args={{ variant: 'secondary' }} />
<Story name="Ghost" args={{ variant: 'ghost' }} />
<Story name="Destructive" args={{ variant: 'destructive' }} />
<Story name="Link" args={{ variant: 'link' }} />

<Story name="Dark destructive" globals={{ theme: 'dark' }} args={{ variant: 'destructive' }} />
