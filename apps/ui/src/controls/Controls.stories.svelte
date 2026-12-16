<script module lang="ts">
	import Controls from './Controls.svelte';
	import preview from '../../.storybook/preview';
	const { Story } = preview.meta({ component: Controls });
</script>

<Story name="Dark" globals={{ theme: 'dark' }} />
<Story name="Light" globals={{ theme: 'light' }} />
