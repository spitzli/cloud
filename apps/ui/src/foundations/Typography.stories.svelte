<script module lang="ts">
	import Typography from './Typography.svelte';
	import preview from '../../.storybook/preview';
	const { Story } = preview.meta({ component: Typography });
</script>

<Story name="Dark" globals={{ theme: 'dark' }} />
<Story name="Light" globals={{ theme: 'light' }} />
