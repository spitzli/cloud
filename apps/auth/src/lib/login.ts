const message = document.getElementById("status")!;
const emailForm = document.querySelector<HTMLFormElement>("#send");
const otpForm = document.querySelector<HTMLFormElement>("#verify");
const consentForm = document.querySelector<HTMLFormElement>("#consent");
const query = location.search.slice(1);
let email: FormDataEntryValue | null;

async function submit(path: string, body: object) {
  const response = await fetch("/api/auth/" + path, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body), redirect: "error",
  });
  if (!response.ok) throw new Error("Request failed");
  return await response.json() as { redirect?: boolean; url?: string };
}

function onSubmit(form: HTMLFormElement | null, action: (button: HTMLButtonElement | null) => Promise<void>) {
  form?.addEventListener("submit", async event => {
    event.preventDefault();
    const button = event.submitter as HTMLButtonElement | null;
    if (button) button.disabled = true;
    try {
      await action(button);
    } catch {
      message.textContent = "The request failed. Check your details and try again.";
    } finally {
      if (button) button.disabled = false;
    }
  });
}

if (emailForm && otpForm) onSubmit(emailForm, async () => {
  const address = new FormData(emailForm).get("email");
  await submit("email-otp/send-verification-otp", { email: address, type: "sign-in" });
  email = address;
  otpForm.hidden = false;
  message.textContent = "If you can sign in with this address, check your inbox for an eight-digit code.";
  otpForm.querySelector<HTMLInputElement>('[name="otp"]')!.focus();
});

async function complete(path: string, body: object) {
  const result = await submit(path, { ...body, oauth_query: query });
  if (result.redirect && result.url) location.assign(result.url);
  else message.textContent = "Signed in. Return to Spitzli Console to continue.";
}

if (otpForm) onSubmit(otpForm, () => complete("sign-in/email-otp", { email, otp: new FormData(otpForm).get("otp") }));
if (consentForm) {
  document.getElementById("scopes")!.textContent = "Requested permissions: " + (new URLSearchParams(query).get("scope") || "");
  onSubmit(consentForm, button => complete("oauth2/consent", { accept: button!.value === "yes" }));
}
