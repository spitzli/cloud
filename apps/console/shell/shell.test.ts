import { test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { page, withShell } from '../view.js';

test('the Bun renderer was generated from the current Kit page', () => {
  execFileSync('bun', ['--no-env-file', 'generate.ts', '--check'], { cwd: import.meta.dir });
});

test('shell rendering keeps simultaneous accounts, labels and form credentials local', async () => {
  await Promise.all(
    [true, false].map(async (operator) => {
      const token = operator ? 'staff"&fixture' : 'account"&fixture';
      const name = operator ? 'Operators' : 'Customers';
      const app = withShell(
        { operator, accounts: !operator, updates: operator, branding: { productName: name } },
        () =>
          Promise.resolve(
            page('Title <demo>', '<section>Already &amp; escaped</section>', 200, {
              parent: { label: 'Back <to settings>', href: '/target?name="demo"' },
              action: { label: 'Add <demo>', href: '/create' },
              logout: { csrf: token },
            }),
          ),
      );
      const path = operator ? '/plugins/example' : '/account/settings';
      const response = await app(
        new Request('https://example.test' + path, { headers: { 'accept-language': 'en' } }),
      );
      const html = await response.text();
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(html).toContain(name);
      expect(html).not.toContain(operator ? 'Customers<span>' : 'Operators<span>');
      expect(html).toContain(
        operator ? 'href="/plugins" aria-current="location"' : 'href="/account/settings" aria-current="page"',
      );
      expect(html).toContain('href="/target?name=&quot;demo&quot;"');
      expect(html).toContain('Already &amp; escaped');
      expect(html).not.toContain('<demo>');
      expect(html).not.toContain('<to settings>');
      expect(html).toContain(
        operator ? 'value="staff&quot;&amp;fixture"' : 'value="account&quot;&amp;fixture"',
      );
      expect(html).not.toContain(operator ? 'value="account' : 'value="staff');
      expect(html).not.toContain('__sveltekit');
    }),
  );
});
