import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8080');
const browser = await chromium.launch();
const page = await browser.newPage();
const errors: string[] = [];
page.on('pageerror', (error) => errors.push(error.message));
try {
	const crawler = await browser.newContext({ javaScriptEnabled: false });
	try {
		const crawlerPage = await crawler.newPage();
		for (const path of ['/', '/iframe.html?id=stories-foundation--default&viewMode=story']) {
			await crawlerPage.goto(new URL(path, base).href);
			await expect(crawlerPage.locator('meta[property="og:title"]')).toHaveAttribute(
				'content',
				'Spitzli Design'
			);
			await expect(crawlerPage.locator('meta[property="og:locale"]')).toHaveAttribute(
				'content',
				'en_US'
			);
			await expect(crawlerPage.locator('meta[property="og:description"]')).toHaveAttribute(
				'content',
				'Components, design tokens and guidelines for Spitzli Cloud.'
			);
			await expect(crawlerPage.locator('meta[name="twitter:description"]')).toHaveAttribute(
				'content',
				'Components, design tokens and guidelines for Spitzli Cloud.'
			);
			await expect(crawlerPage.locator('meta[property="og:type"]')).toHaveAttribute(
				'content',
				'website'
			);
			await expect(crawlerPage.locator('meta[property="og:url"]')).toHaveAttribute(
				'content',
				'https://ui.spitzli.cloud/'
			);
			await expect(crawlerPage.locator('link[rel="canonical"]')).toHaveAttribute(
				'href',
				'https://ui.spitzli.cloud/'
			);
			await expect(crawlerPage.locator('meta[property="og:image"]')).toHaveAttribute(
				'content',
				'https://ui.spitzli.cloud/spitzli/design-og-en.png'
			);
			await expect(crawlerPage.locator('meta[property="og:image:alt"]')).toHaveAttribute(
				'content',
				/Spitzli Design/
			);
			await expect(crawlerPage.locator('meta[property="og:image:width"]')).toHaveAttribute(
				'content',
				'1200'
			);
			await expect(crawlerPage.locator('meta[property="og:image:height"]')).toHaveAttribute(
				'content',
				'630'
			);
			await expect(crawlerPage.locator('meta[name="twitter:card"]')).toHaveAttribute(
				'content',
				'summary_large_image'
			);
			await expect(crawlerPage.locator('meta[name="twitter:image"]')).toHaveAttribute(
				'content',
				'https://ui.spitzli.cloud/spitzli/design-og-en.png'
			);
		}
	} finally {
		await crawler.close();
	}
	const image = await page.request.get(new URL('/spitzli/design-og-en.png', base).href);
	assert.equal(image.status(), 200);
	assert.match(image.headers()['content-type'] ?? '', /^image\/png/);
	const png = await image.body();
	assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
	assert.equal(png.readUInt32BE(16), 1200);
	assert.equal(png.readUInt32BE(20), 630);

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
	await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(14, 14, 17)');

	await page.goto(new URL('/?path=/story/stories-foundation--default', base).href);
	await expect(page.getByRole('link', { name: 'Spitzli Design', exact: true })).toBeVisible();
	const canvas = page.frameLocator('#storybook-preview-iframe');
	await expect(canvas.locator('body')).toHaveCSS('background-color', 'rgb(14, 14, 17)');
	const switchToLight = page.getByRole('button', { name: 'Light', exact: true });
	await expect(switchToLight).toHaveText('Light');
	await switchToLight.click();
	await expect(canvas.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
	await expect(canvas.locator('html')).not.toHaveClass(/dark/);
	const switchToDark = page.getByRole('button', { name: 'Dark', exact: true });
	await expect(switchToDark).toHaveText('Dark');
	await switchToDark.click();
	await expect(canvas.locator('body')).toHaveCSS('background-color', 'rgb(14, 14, 17)');
	await expect(page.getByRole('button', { name: 'Light', exact: true })).toBeVisible();
	await page.goto(new URL('/?path=/story/stories-foundation--light', base).href);
	await expect(canvas.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
	await expect(page.getByRole('button', { name: 'Theme set by story' })).toBeDisabled();

	await page.goto(new URL('/iframe.html?id=start-here--docs&viewMode=docs', base).href);
	await expect(page.getByRole('heading', { name: /Spitzli Design$/ })).toBeVisible();
	await page.goto(new URL('/iframe.html?id=stories-foundation--docs&viewMode=docs', base).href);
	await expect(page.getByRole('heading', { name: /Foundation$/ })).toBeVisible();
	assert.deepEqual(errors, [], 'Static Storybook must not emit browser errors');
	console.log(
		'Static Storybook: interaction, docs, themes, branding, no-JS social metadata, OG image and private MCP checks passed.'
	);
} finally {
	await browser.close();
}
