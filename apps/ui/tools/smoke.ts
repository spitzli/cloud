import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8080');
const browser = await chromium.launch();
const page = await browser.newPage();
const errors: string[] = [];
page.on('pageerror', (error) => errors.push(error.message));
try {
	const index = await page.request.get(new URL('/index.json', base).href);
	assert.equal(index.status(), 200);
	const manifest = await page.request.get(new URL('/manifests/components.json', base).href);
	assert.equal(manifest.status(), 200);
	assert.equal((await page.request.get(new URL('/mcp', base).href)).status(), 404);

	await page.goto(new URL('/iframe.html?id=stories-foundation--default&viewMode=story', base).href);
	await expect(page.getByRole('status')).toHaveText('Interactions: 1');
	await page.getByRole('button', { name: 'Run interaction' }).click();
	await expect(page.getByRole('status')).toHaveText('Interactions: 2');

	await expect(page.locator('html')).toHaveClass(/dark/);
	await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(22, 22, 27)');

	await page.goto(new URL('/?path=/story/stories-foundation--default', base).href);
	await expect(page.getByRole('link', { name: 'Spitzli Design', exact: true })).toBeVisible();
	const canvas = page.frameLocator('#storybook-preview-iframe');
	await expect(canvas.locator('body')).toHaveCSS('background-color', 'rgb(22, 22, 27)');
	await page.getByRole('button', { name: 'Theme', exact: true }).click();
	await expect(canvas.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
	await expect(canvas.locator('html')).not.toHaveClass(/dark/);
	await page.getByRole('button', { name: 'Theme', exact: true }).click();
	await expect(canvas.locator('body')).toHaveCSS('background-color', 'rgb(22, 22, 27)');

	await page.goto(new URL('/iframe.html?id=start-here--docs&viewMode=docs', base).href);
	await expect(page.getByRole('heading', { name: /Spitzli Design$/ })).toBeVisible();
	await page.goto(new URL('/iframe.html?id=stories-foundation--docs&viewMode=docs', base).href);
	await expect(page.getByRole('heading', { name: /Foundation$/ })).toBeVisible();
	assert.deepEqual(errors, [], 'Static Storybook must not emit browser errors');
	console.log(
		'Static Storybook: interaction, MDX, autodocs, metadata, dark/light canvas, branding and private MCP checks passed.'
	);
} finally {
	await browser.close();
}
