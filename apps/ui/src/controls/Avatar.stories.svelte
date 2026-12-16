<script module lang="ts">
	import { Avatar } from '@spitzli/ui/svelte';
	import { expect } from 'storybook/test';
	import preview from '../../.storybook/preview';
	const { Story } = preview.meta({ component: Avatar, tags: ['autodocs'] });
</script>

<Story
	name="Initials"
	args={{ name: 'Taylor West', initials: 'TW' }}
	play={async ({ canvas }) => {
		await expect(canvas.getByRole('img', { name: 'Taylor West' })).toHaveTextContent('TW');
	}}
/>
