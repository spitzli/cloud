import assert from "node:assert/strict";
import { chromium } from "playwright";
import { assertBuiltPages, formPage } from "../pages";

await assertBuiltPages();
for (const path of ["/", "/_app/version.json", "/dist/login.js", "/login/", "/consent.html"]) {
  assert.equal(formPage(path), undefined);
}
for (const path of ["/login", "/consent", "/login.js"]) {
  const response = formPage(path)!;
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("content-security-policy"),
    "default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
  if (path !== "/login.js") {
    const html = await response.text();
    assert.deepEqual(html.match(/<script[^>]*>.*?<\/script>/gs), ['<script src="/login.js" defer></script>']);
    assert.doesNotMatch(html, /<style|_app\//);
  }
}

const origin = "https://auth.example.test";
const query = "scope=openid%20email&state=state%2Bfixture";
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  const calls: {path:string; body:unknown}[] = [];
  let reject = true;
  page.on("pageerror", e => errors.push(e.name));
  page.on("console", event => { if (/content security policy/i.test(event.text())) errors.push("CSP"); });
  await page.route("**/*", async route => {
    const req = route.request();
    const {origin: target, pathname} = new URL(req.url());
    if (origin === target && req.method() === "GET") {
      const response = formPage(pathname);
      if (response) return route.fulfill({headers: Object.fromEntries(response.headers), body:await response.text()});
    }
    if (origin === target && req.method() === "POST" && pathname.startsWith("/api/auth/")) {
      calls.push({path:pathname,body:req.postDataJSON()});
      return route.fulfill({status:reject ? 403 : 200, json:{}});
    }
    errors.push("Unexpected request");
    return route.abort();
  });
  await page.goto(origin+"/login?"+query);
  assert.equal(await page.title(), "Sign in · Spitzli Auth");
  const email = "customer@example.test";
  await page.getByLabel("Email address").fill(email);
  const send = page.getByRole("button", {name:"Send sign-in code"});
  await send.click();
  await page.getByText("The request failed.", {exact:false}).waitFor();
  assert.equal(await send.isEnabled(),true);
  assert.equal(await page.getByLabel("Email code").isVisible(),false);
  reject = false;
  await send.click();
  const otp = page.getByLabel("Email code");
  await otp.waitFor();
  assert.equal(await otp.evaluate(element => element === document.activeElement),true);
  assert.deepEqual(calls.at(-1), {path:"/api/auth/email-otp/send-verification-otp",body:{email,type:"sign-in"}});
  await otp.fill("123456");
  assert.equal(await otp.evaluate(el=>(el as HTMLInputElement).checkValidity()),false);
  await otp.fill("01234567");
  await page.getByRole("button",{name:"Sign in",exact:true}).click();
  await page.getByText("Signed in.",{exact:false}).waitFor();
  assert.deepEqual(calls.at(-1), {path:"/api/auth/sign-in/email-otp",body:{email,otp:"01234567",oauth_query:query}});
  for (const accept of [false,true]) {
    await page.goto(origin+"/consent?"+query);
    await page.getByText("Requested permissions: openid email",{exact:true}).waitFor();
    await page.getByRole("button",{name:accept?"Allow":"Deny"}).click();
    await page.getByText("Signed in.",{exact:false}).waitFor();
    assert.deepEqual(calls.at(-1), {path:"/api/auth/oauth2/consent",body:{accept,oauth_query:query}});
  }
  assert.equal(calls.length, 5);
  assert.deepEqual(errors,[]);
  console.log("Auth forms, code validation, consent choices, OAuth query and CSP passed");
} finally {
  await browser.close();
}
