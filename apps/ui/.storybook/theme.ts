import { create } from 'storybook/theming';

export const spitzliTheme = create({
	base: 'dark',
	brandTitle:
		'<span class="spitzli-design-brand"><img src="/spitzli/favicon.svg" alt="" />Spitzli Design</span>',
	brandUrl: '/',
	brandTarget: '_self',
	fontBase: '"Stack Sans Text", system-ui, sans-serif',
	fontCode: 'ui-monospace, monospace',
	colorPrimary: '#5eebd4',
	colorSecondary: '#0f766e',
	appBg: '#09090b',
	appContentBg: '#16161b',
	appPreviewBg: '#16161b',
	appBorderColor: '#41414a',
	appBorderRadius: 8,
	textColor: '#f5f5f6',
	textInverseColor: '#1a1a20',
	barBg: '#16161b',
	barTextColor: '#b6b6c0',
	barSelectedColor: '#5eebd4',
	inputBg: '#16161b',
	inputBorder: '#41414a',
	inputTextColor: '#f5f5f6'
});
