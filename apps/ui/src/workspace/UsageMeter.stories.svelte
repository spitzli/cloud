<script module lang="ts">
	import preview from '../../.storybook/preview';
	import { UsageMeter } from '@spitzli/ui';
	const { Story } = preview.meta({
		component: UsageMeter,
		tags: ['autodocs'],
		args: { label: 'Memory', value: 1.5, limit: 4, unit: 'GiB' }
	});
</script>

<Story name="Normal" />
<Story name="Warning" args={{ tone: 'warning', value: 3.4 }} />
<Story name="Limit reached" args={{ tone: 'danger', value: 4 }} />
<Story name="Unmetered" args={{ limit: 0 }} />
