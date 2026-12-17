import { mount } from 'svelte';
import ReleaseChecklist from './ReleaseChecklist.svelte';

const target = document.getElementById('spitzli-plugin');
if (!target) throw new Error('Missing Spitzli UI plugin root');
mount(ReleaseChecklist, { target });
