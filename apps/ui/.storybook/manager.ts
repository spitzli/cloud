import { createElement } from 'react';
import { Button } from 'storybook/internal/components';
import { addons, types, useGlobals, useParameter } from 'storybook/manager-api';
import { spitzliTheme } from './theme';

addons.setConfig({ theme: spitzliTheme });

function ThemeSwitch() {
	const [globals, updateGlobals, storyGlobals] = useGlobals();
	const { disable, themeOverride } = useParameter<{ disable?: boolean; themeOverride?: string }>(
		'themes',
		{}
	);
	if (disable) return null;

	const locked = 'theme' in storyGlobals || Boolean(themeOverride);
	const nextLabel = globals.theme === 'light' ? 'Dark' : 'Light';
	const nextTheme = nextLabel.toLowerCase();
	const label = locked ? 'Theme set by story' : nextLabel;

	return createElement(
		Button,
		{
			ariaLabel: label,
			variant: 'ghost',
			disabled: locked,
			tooltip: locked ? 'Theme set by the story' : `Switch to ${nextTheme} theme`,
			onClick: () => updateGlobals({ theme: nextTheme })
		},
		label
	);
}

addons.register('spitzli/theme', () => {
	addons.add('spitzli/theme/switch', {
		title: 'Theme',
		type: types.TOOL,
		match: ({ viewMode }) => viewMode === 'story' || viewMode === 'docs',
		render: ThemeSwitch
	});
});
