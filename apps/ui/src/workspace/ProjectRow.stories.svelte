<script module lang="ts">
	import preview from '../../.storybook/preview';
	import { ProjectRow } from '@spitzli/ui';
	import { projects } from './fixtures';
	const { Story } = preview.meta({ component: ProjectRow, tags: ['autodocs'] });
</script>

<Story name="Deployed" args={{ project: projects[0] }} />
<Story name="Building" args={{ project: projects[1] }} />
<Story name="Failed" args={{ project: projects[3] }} />
