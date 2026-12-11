<script module lang="ts">
	import { PluginButton } from '@spitzli/ui/svelte';
	import { expect, fn } from 'storybook/test';
	import preview from '../../.storybook/preview';

	const { Story } = preview.meta({ component: PluginButton });
</script>

<Story name="Default" args={{ onclick: fn() }}>
	{#snippet template(args)}
		<PluginButton {...args}>Reset checklist</PluginButton>
	{/snippet}
</Story>

<Story
	name="Keyboard"
	args={{ onclick: fn() }}
	play={async ({ canvas, userEvent, args }) => {
		const button = canvas.getByRole('button', { name: 'Reset checklist' });
		button.focus();
		await userEvent.keyboard('{Enter}');
		await expect(args.onclick).toHaveBeenCalledOnce();
	}}
>
	{#snippet template(args)}
		<PluginButton {...args}>Reset checklist</PluginButton>
	{/snippet}
</Story>

<Story
	name="Disabled"
	args={{ disabled: true }}
	play={async ({ canvas }) => {
		await expect(canvas.getByRole('button', { name: 'Reset checklist' })).toBeDisabled();
	}}
>
	{#snippet template(args)}
		<PluginButton {...args}>Reset checklist</PluginButton>
	{/snippet}
</Story>
