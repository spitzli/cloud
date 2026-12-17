import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';

export async function consoleMailEvidence(origin: string, mailbox: string) {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const email = `core-mail-${randomBytes(8).toString('hex')}@example.test`;
    await page.goto(new URL('/register', origin).href);
    await page.locator('input[name=firstname]').fill('Klara');
    await page.locator('input[name=lastname]').fill('Demo');
    await page.locator('input[name=email]').fill(email);
    await page.getByText('Password', { exact: true }).click();
    await page.getByRole('button', { name: 'Continue' }).click();
    const password = 'Fixture-Z!'+randomBytes(12).toString('hex');
    await page.locator('input[name=password]').fill(password);
    await page.locator('input[name=confirmPassword]').fill(password);
    await page.getByRole('button', { name: 'Continue' }).click();
    let message: { ID: string; To: { Address: string }[] } | undefined;
    for (let attempt=0;attempt<45;attempt++) {
      const inbox = await fetch(new URL('/api/v1/messages',mailbox)).then(reply=>reply.json()) as { messages: { ID: string; To: { Address: string }[] }[] };
      message = inbox.messages.find(item=>item.To.some(recipient => recipient.Address === email));
      if (message) break;
      await Bun.sleep(400);
    }
    assert(message, 'Zitadel verification did not reach Mailpit');
    const delivered = await fetch(new URL(`/api/v1/message/${message.ID}`,mailbox)).then(reply=>reply.json()) as { From: { Address: string }; Text: string };
    assert.equal(delivered.From.Address,'noreply@spitzli.test');
    const link = delivered.Text.match(/http:\/\/localhost:\d+\/ui\/v2\/login\/verify\?[^\s<>]+/)?.[0];
    assert(link, 'Verification link missing');
    const code = new URL(link.replaceAll('&amp;','&')).searchParams.get('code');
    assert(code, 'Verification code missing');
    await page.locator('input[name=code]').fill(code);
    await page.getByRole('button', { name: /^(continue|verify|confirm)$/i }).first().click();
    await page.waitForURL(url => url.origin === origin, { timeout: 20_000 });
  } finally { await browser.close(); }
}
