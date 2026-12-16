<script module lang="ts">
	import preview from '../../.storybook/preview';
	import Workspace from './Workspace.svelte';
	import { expect } from 'storybook/test';
	const { Story } = preview.meta({ component: Workspace, parameters: { layout: 'fullscreen' } });
</script>

<Story name="Overview" />
<Story
	name="Switch workspace"
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(canvas.getByRole('button', { name: 'View all 6' }));
		await expect(canvas.getByRole('searchbox', { name: 'Search projects' })).toBeVisible();
		await userEvent.click(canvas.getByRole('button', { name: 'Switch workspace, Acme Studio' }));
		await userEvent.click(canvas.getByRole('button', { name: /Taylor’s sandbox/ }));
		await expect(canvas.getByText('No projects yet')).toBeVisible();
		await userEvent.click(canvas.getByRole('button', { name: /Switch workspace/ }));
		await userEvent.click(canvas.getByRole('button', { name: /Acme Studio/ }));
	}}
/>
<Story name="Light" globals={{ theme: 'light' }} />
<Story name="Usage limits" args={{ scenario: 'limits' }} />
<Story name="All clear" args={{ scenario: 'clear' }} />
<Story name="No projects" args={{ scenario: 'empty' }} />
<Story name="Loading" args={{ initial: 'Projects', scenario: 'loading' }} />
<Story name="Projects" args={{ initial: 'Projects' }} />
<Story
	name="Create project"
	args={{ scenario: 'empty' }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(canvas.getByRole('button', { name: 'New project' }));
		await userEvent.type(canvas.getByRole('textbox', { name: 'Project name' }), 'Team API');
		await userEvent.click(canvas.getByRole('button', { name: 'Create project' }));
		await expect(canvas.getByRole('link', { name: /Team API/ })).toBeVisible();
	}}
/>

<Story
	name="Keyboard search"
	play={async ({ canvas, userEvent }) => {
		await userEvent.keyboard('{Control>}k{/Control}');
		const field = await canvas.findByRole('searchbox', { name: 'Find a page or project' });
		await expect(field).toHaveFocus();
		await userEvent.type(field, 'Projects');
		await userEvent.keyboard('{ArrowDown}{Enter}');
		await expect(canvas.getByRole('searchbox', { name: 'Search projects' })).toBeVisible();
	}}
/>
