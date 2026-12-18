import { afterAll, beforeAll, expect, test } from "bun:test";
import { enhanceDialog } from "@spitzli/ui/dialog";
import { chromium, type Browser } from "playwright";
import { dialogScript } from "./dialogs.js";
import { helpHeading, helpLabel, page as render } from "./view.js";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

test("enhanceDialog restores focus on Escape and restores the original disclosure on destroy", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<details><summary>Bearbeiten</summary><form method="post">
      <input name="name"><button type="submit" name="save">Speichern</button>
    </form></details>`);
    await page.addScriptTag({ content: `const enhanced = (${enhanceDialog.toString()})(document.querySelector("details"));` });
    const trigger = page.getByRole("button", { name: "Bearbeiten" });
    await trigger.click();
    await page.getByRole("dialog", { name: "Bearbeiten" }).waitFor();
    await page.getByRole("textbox").fill("Test");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement?.classList.contains("sz-dialog-trigger"));
    await trigger.click();
    await page.evaluate("enhanced.destroy()");
    expect(await page.locator("dialog,.sz-dialog-trigger,.sz-dialog-actions").count()).toBe(0);
    await page.locator("summary").click();
    expect(await page.getByRole("textbox").inputValue()).toBe("Test");
    expect(await page.locator('details form > button[name="save"]').count()).toBe(1);
  } finally {
    await page.close();
  }
});

test("installDialogs aborts a pending offering selection on close without navigating", async () => {
  const page = await browser.newPage();
  try {
    await page.route("https://panel.example/**", route => route.fulfill({
      contentType: "text/html",
      body: '<a href="/new" data-drawer-link>Erstellen</a>',
    }));
    await page.goto("https://panel.example/");
    await page.addScriptTag({ content: `
      window.fetch = (url, {signal}) => {
        if (!url.search) return Promise.resolve(new Response(
          '<h1>Angebot</h1><div data-drawer-content><form method="get"><input name="offering" value="a"><button>Auswählen</button></form></div>'
        ));
        return new Promise((_, reject) => {
          document.body.dataset.pending = "true";
          signal.addEventListener("abort", () => {
            document.body.dataset.aborted = "true";
            reject(signal.reason);
          });
        });
      };
      ${dialogScript}` });
    await page.getByRole("link").click();
    await page.getByRole("button", { name: "Auswählen" }).click();
    await page.locator("body[data-pending]").waitFor();
    await page.keyboard.press("Escape");
    await page.locator("body[data-aborted]").waitFor();
    await page.waitForFunction(() => !document.querySelector("[aria-busy]"));
    expect(await page.locator("dialog,details").count()).toBe(0);
    expect(await page.locator("a:focus").count()).toBe(1);
    expect(page.url()).toBe("https://panel.example/");
  } finally {
    await page.close();
  }
});

test("tool pages load both their transport and the dialog enhancement", async () => {
  for (const options of [{ projectTool: true } as const, { frameOrigin: "https://plugins.example" }]) {
    const response = render("Tool", "<section>Tool</section>", 200, options);
    const html = await response.text();
    expect(html).toContain('src="/copy.js"');
    expect(html).toContain("frameOrigin" in options ? "/plugin-bridge.js" : "/project-tool.js");
  }
});

test("help works on hover, focus and touch and Escape dismisses help before the drawer", async () => {
  const page = await browser.newPage({ hasTouch: true });
  try {
    const card = helpHeading("Installation", "Stand der Installation");
    const field = helpLabel("jobs", "Aufträge", "Anzahl < 9");
    const standalone = await render("Panel", card).text();
    expect(standalone).toContain('src="/copy.js"');
    await page.setContent(`<main>${card}<form data-drawer="Bearbeiten">${field}<input id="jobs"></form></main>`);
    await page.addScriptTag({ content: dialogScript });
    const button = page.getByRole("button", { name: "Hilfe zu „Installation“" });
    const tip = page.getByRole("tooltip");
    await button.hover();
    expect(await tip.textContent()).toBe("Stand der Installation");
    await tip.hover();
    expect(await tip.isVisible()).toBe(true);
    await page.mouse.move(0, 0);
    expect(await tip.count()).toBe(0);
    await button.tap();
    expect(await tip.isVisible()).toBe(true);
    await button.tap();
    expect(await tip.count()).toBe(0);
    await page.getByRole("button", { name: "Bearbeiten" }).click();
    await page.keyboard.press("Tab");
    expect(await tip.textContent()).toBe("Anzahl < 9");
    expect(await page.getByLabel("Aufträge").count()).toBe(1);
    await page.keyboard.press("Escape");
    expect(await tip.count()).toBe(0);
    expect(await page.getByRole("dialog").isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
  } finally {
    await page.close();
  }
});
