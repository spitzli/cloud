<script module lang="ts">
	import preview from '../../.storybook/preview';
	import { ProjectList } from '@spitzli/ui';
	import { projects } from './fixtures';
	import { expect, fn } from 'storybook/test';
	const { Story } = preview.meta({
		component: ProjectList,
		tags: ['autodocs'],
		args: { projects, onselect: fn() }
	});
</script>

<Story
	name="Search and sort"
	play={async ({ canvas, userEvent, args }) => {
		const search = canvas.getByRole('searchbox');
		await userEvent.type(search, 'shop.spitzli');
		await expect(canvas.getAllByRole('link')).toHaveLength(1);
		await userEvent.click(canvas.getByRole('link', { name: /Shop/ }));
		await expect(args.onselect).toHaveBeenCalledWith(projects[0]);
		await userEvent.clear(search);
		await userEvent.selectOptions(canvas.getByRole('combobox'), 'name');
		await expect(canvas.getAllByRole('link')[0]).toHaveTextContent('Billing API');
	}}
/>
<Story name="No results" args={{ query: 'api-v2' }} />
<Story
	name="Clear search"
	args={{ query: 'api-v2' }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.click(canvas.getByRole('button', { name: 'Clear search' }));
		await expect(canvas.getByRole('searchbox')).toHaveFocus();
		await expect(canvas.getAllByRole('link')).toHaveLength(6);
	}}
/>
<Story name="Empty" args={{ projects: [], oncreate: fn(), onguide: fn() }} />
<Story name="Loading" args={{ loading: true }} />
<Story name="Compact" args={{ searchable: false }} />
