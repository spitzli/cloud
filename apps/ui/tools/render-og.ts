import { fileURLToPath } from 'node:url';
import { copyFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const browser = await chromium.launch();
try {
	const page = await browser.newPage({
		viewport: { width: 1200, height: 630 },
		deviceScaleFactor: 1
	});
	await page.goto(new URL('./og-image.html', import.meta.url).href);
	await page.evaluate(() => document.fonts.ready);
	await page.screenshot({
		path: fileURLToPath(new URL('../static/spitzli/design-og-en.png', import.meta.url))
	});
	// Keep previously shared image URLs working with the corrected English card.
	await copyFile(
		new URL('../static/spitzli/design-og-en.png', import.meta.url),
		new URL('../static/spitzli/design-og.png', import.meta.url)
	);
} finally {
	await browser.close();
}
