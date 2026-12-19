import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";
import { now, sealCookie } from "../console/auth.js";
import { createOperator } from "./server.js";

test("the mounted editor lints, imports files and submits the edited text under the panel CSP", async () => {
  const config = {
    origin: "https://panel.example", basePath: "/operator", issuer: "https://auth.example",
    coreOrigin: "http://127.0.0.1:8090", clientId: "staff", scopes: "openid",
    bind: "127.0.0.1", port: 3001, key: randomBytes(32),
  };
  const cookie = sealCookie(config, "__Secure-spitzli-operator-session", { accessToken: "staff", csrf: "test" }, now() + 60, "/operator");
  const app = createOperator(config, () => Promise.resolve(Response.json({
    offerings: [{ id: "1", slug: "demo", name: "Demo", visibility: "catalog", revisions: [] }],
  })));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: "de-DE", colorScheme: "dark" });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await page.route(config.origin + "/**", async route => {
      const response = await app(new Request(route.request().url(), { headers: { cookie: cookie.split(";")[0]! } }));
      await route.fulfill({ headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    });
    await page.goto(config.origin + "/operator/offerings");
    await page.getByRole("button", { name: "Revision hinzufügen" }).click();
    const editor = page.getByRole("textbox", { name: "Spezifikation (YAML oder JSON)" });
    const field = page.locator('textarea[name="spec"]');
    expect(errors).toEqual([]);
    expect(await field.isVisible()).toBe(false);
    await editor.click();
    await page.keyboard.insertText('{"schema":');
    await page.getByText(/JSON, Zeile 1/).waitFor();
    await page.locator(".cm-lintRange-error").waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Tab");
    // Escape releases the editor's Tab trap; the next stop is the file field's help button.
    const fileHelp = page.getByRole("button", { name: "Hilfe zu „Oder Datei hochladen“" });
    expect(await fileHelp.evaluate(element => element === document.activeElement)).toBe(true);
    await page.keyboard.press("Tab");
    const file = page.getByLabel("Oder Datei hochladen");
    expect(await file.evaluate(element => element === document.activeElement)).toBe(true);
    await file.setInputFiles({ name: "demo.txt", mimeType: "text/plain", buffer: Buffer.from("abc") });
    await page.getByText(/Bitte eine YAML-/).waitFor();
    expect(await field.inputValue()).toBe('{"schema":');
    await file.setInputFiles({ name: "demo.yml", mimeType: "text/yaml", buffer: Buffer.from("schema: 1") });
    await page.locator(".cm-lintRange-error").waitFor({ state: "detached" });
    expect(await field.inputValue()).toBe("schema: 1");
    await editor.press("ControlOrMeta+a");
    await page.keyboard.insertText("schema: 2\nfields: []\n");
    expect(await field.inputValue()).toBe("schema: 2\nfields: []\n");
    const submitted = await field.evaluate((textarea: HTMLTextAreaElement) => {
      const form = textarea.form!;
      const result = { spec: "", size: -1 };
      form.addEventListener("submit", event => {
        event.preventDefault();
        const data = new FormData(form);
        result.spec = data.get("spec") as string;
        result.size = (data.get("file") as File).size;
      }, { once: true });
      textarea.value = "";
      form.requestSubmit();
      return result;
    });
    expect(submitted).toEqual({ spec: "schema: 2\nfields: []\n", size: 0 });
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 15000);
