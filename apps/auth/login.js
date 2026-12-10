const status = document.getElementById("status");
const emailForm = document.getElementById("send");
const otpForm = document.getElementById("verify");
const consentForm = document.getElementById("consent");
const query = location.search.slice(1);
let email;

async function submit(path, body) {
  const response = await fetch("/api/auth/" + path, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body), redirect: "error",
  });
  if (!response.ok) throw new Error("Request failed");
  return response.json();
}

function onSubmit(form, action) {
  form?.addEventListener("submit", async event => {
    event.preventDefault();
    const button = event.submitter;
    if (button) button.disabled = true;
    try {
      await action(button);
    } catch {
      status.textContent = "The request failed. Check your details and try again.";
    } finally {
      if (button) button.disabled = false;
    }
  });
}

onSubmit(emailForm, async () => {
  const address = new FormData(emailForm).get("email");
  await submit("email-otp/send-verification-otp", { email: address, type: "sign-in" });
  email = address;
  otpForm.hidden = false;
  status.textContent = "If you can sign in with this address, check your inbox for an eight-digit code.";
  otpForm.elements.otp.focus();
});

async function complete(path, body) {
  const result = await submit(path, { ...body, oauth_query: query });
  if (result.redirect && result.url) location.assign(result.url);
  else status.textContent = "Signed in. Return to Spitzli Console to continue.";
}

onSubmit(otpForm, () => complete("sign-in/email-otp", { email, otp: new FormData(otpForm).get("otp") }));
if (consentForm) {
  document.getElementById("scopes").textContent = "Requested permissions: " + (new URLSearchParams(query).get("scope") || "");
  onSubmit(consentForm, button => complete("oauth2/consent", { accept: button.value === "yes" }));
}
