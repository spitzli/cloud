import { button, card, checkbox, connectPlugin, heading, mount, text } from '@spitzli/ui';

const progress = text('', true);
progress.setAttribute('role', 'status');
const context = text('Open this tool in a Spitzli project.', true);
const steps = [
  'Check the deployment configuration',
  'Review the latest build',
  'Confirm the app is reachable',
];
const checks = steps.map(step => checkbox(step, updateProgress));
function updateProgress() {
  const completed = checks.filter(check => check.input.checked).length;
  progress.textContent = `${completed} of ${checks.length} complete`;
}
const reset = button('Reset checklist', () => {
  for (const { input } of checks) input.checked = false;
  updateProgress();
});
updateProgress();
mount(heading(1, 'Release checklist'), context, card(...checks.map(check => check.element), progress, reset));
const params = new URLSearchParams(location.search);
connectPlugin(params.get('parent') ?? '', params.get('channel') ?? '', () => {
  context.textContent = 'Current project connected.';
});
