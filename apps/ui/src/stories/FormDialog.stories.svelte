<script module lang="ts">
	import { FormDialog } from '@spitzli/ui';
	import { expect, waitFor } from 'storybook/test';
	import preview from '../../.storybook/preview';
	const { Story } = preview.meta({ component: FormDialog });
</script>

<Story
	name="Drawer"
	args={{ title: 'Invite a member' }}
	play={async ({ canvas, userEvent }) => {
		const trigger = canvas.getByRole('button', { name: 'Invite a member' });
		await userEvent.click(trigger);
		await expect(canvas.getByRole('dialog', { name: 'Invite a member' })).toBeVisible();
		await userEvent.tab();
		await expect(canvas.getByRole('textbox')).toHaveFocus();
		await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(trigger).toHaveFocus());
	}}
>
	{#snippet template(args)}
		<FormDialog {...args}>
			<form method="dialog">
				<label class="sz-field">Email<input type="email" required /></label>
				<button class="sz-button" data-variant="primary" type="submit">Invite</button>
			</form>
		</FormDialog>
	{/snippet}
</Story>

<Story
	name="Confirmation"
	args={{ title: 'Delete project', mode: 'confirm' }}
	play={async ({ canvas, userEvent }) => {
		const trigger = canvas.getByRole('button', { name: 'Delete project' });
		await userEvent.click(trigger);
		await expect(canvas.getByRole('dialog')).toHaveAttribute('data-mode', 'confirm');
		await userEvent.click(canvas.getByRole('button', { name: 'Close' }));
		await waitFor(() => expect(trigger).toHaveFocus());
		await userEvent.click(trigger);
		await userEvent.click(canvas.getByRole('button', { name: 'Delete' }));
		await waitFor(() => expect(canvas.queryByRole('dialog')).toBeNull());
	}}
>
	{#snippet template(args)}
		<FormDialog {...args}>
			<form method="dialog">
				<p class="sz-dialog-warning">The project will be permanently deleted.</p>
				<button class="sz-button" type="submit">Delete</button>
			</form>
		</FormDialog>
	{/snippet}
</Story>
