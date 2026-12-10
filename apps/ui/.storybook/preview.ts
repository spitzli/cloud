import { definePreview } from '@storybook/sveltekit';
import a11y from '@storybook/addon-a11y';
import docs from '@storybook/addon-docs';
import '../src/routes/layout.css';

export default definePreview({
	addons: [a11y(), docs()],
	parameters: {
		a11y: { test: 'error' },
		controls: { matchers: { color: /(background|color)$/i, date: /Date$/i } },
		layout: 'padded'
	}
});
