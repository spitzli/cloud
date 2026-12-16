<script module lang="ts">
	import { StatusBadge } from '@spitzli/ui/svelte';
	import preview from '../../.storybook/preview';
	const { Story } = preview.meta({
		component: StatusBadge,
		tags: ['autodocs'],
		argTypes: { status: { control: 'select', options: ['live', 'building', 'failed'] } }
	});
</script>

<Story name="Live" args={{ status: 'live' }} />
<Story name="Building" args={{ status: 'building' }} />
<Story name="Failed" args={{ status: 'failed' }} />
<Story args={{ status: 'live' }} name="Light" globals={{ theme: 'light' }}>
	<div class="flex flex-wrap gap-3">
		<StatusBadge status="live" /><StatusBadge status="building" /><StatusBadge status="failed" />
	</div>
</Story>
