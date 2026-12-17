import { definePreview } from '@storybook/sveltekit';
import a11y from '@storybook/addon-a11y';
import docs from '@storybook/addon-docs';
import addonThemes, { withThemeByClassName } from '@storybook/addon-themes';
import { spitzliTheme } from './theme';
import '../src/routes/layout.css';

export default definePreview({
	addons: [a11y(), docs(), addonThemes()],
	decorators: [withThemeByClassName({ themes: { light: '', dark: 'dark' }, defaultTheme: 'dark' })],
	initialGlobals: { theme: 'dark' },
	parameters: {
		a11y: { test: 'error' },
		docs: { theme: spitzliTheme },
		backgrounds: { disable: true },
		controls: { matchers: { color: /(background|color)$/i, date: /Date$/i } },
		layout: 'padded'
	}
});
