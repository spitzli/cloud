<script module lang="ts">
	import { Field } from '@spitzli/ui/svelte';
	import { expect, fn } from 'storybook/test';
	import preview from '../../.storybook/preview';
	const { Story } = preview.meta({
		component: Field,
		tags: ['autodocs'],
		args: { label: 'Project name', oninput: fn() }
	});
</script>

<Story name="Text" args={{ value: 'Storefront' }} />
<Story
	name="Placeholder"
	args={{ placeholder: 'Enter a name' }}
	play={async ({ canvas, userEvent, args }) => {
		const field = canvas.getByRole('textbox', { name: 'Project name' });
		await userEvent.type(field, 'Storefront');
		await expect(field).toHaveValue('Storefront');
		await expect(args.oninput).toHaveBeenLastCalledWith('Storefront');
	}}
/>
<Story
	name="Select"
	args={{
		label: 'Region',
		value: 'fra',
		options: [
			{ label: 'Frankfurt', value: 'fra' },
			{ label: 'Zurich', value: 'zrh' }
		]
	}}
	play={async ({ canvas, userEvent, args }) => {
		const field = canvas.getByRole('combobox', { name: 'Region' });
		await userEvent.selectOptions(field, 'zrh');
		await expect(field).toHaveValue('zrh');
		await expect(args.oninput).toHaveBeenLastCalledWith('zrh');
	}}
/>
<Story name="Hint" args={{ hint: 'Choose a unique name within your workspace.' }} />
<Story
	name="Error"
	exportName="ErrorState"
	args={{ value: 'Storefront', error: 'This project name is already in use.' }}
	play={async ({ canvas }) => {
		await expect(canvas.getByRole('textbox')).toHaveAccessibleDescription(
			'This project name is already in use.'
		);
	}}
/>
<Story name="Disabled" args={{ value: 'Storefront', disabled: true }} />
