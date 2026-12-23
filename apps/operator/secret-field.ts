import {operatorCan} from "../console/i18n.js";
import { escaping as e } from "../console/view.js";
import { gettext as tr } from "./stripe-gettext.js";

export function secretField(name: "token" | "api_key" | "webhook_secret", label: string, hint: string, configured = true) {
  const max = {token:4096, api_key:255, webhook_secret:512}[name];
  const id = "credential-" + name;
  return `<div class="actions" data-secret-field>
    <label>${e(label)}<input type="password" name="${name}" autocomplete="new-password" spellcheck="false"
      autocapitalize="off" maxlength="${max}" id="${id}" aria-describedby="${e(hint)}"
      ${configured ? 'disabled placeholder="••••••••••••"' : "required"}></label>
    ${configured && (name!=="token"||operatorCan("operator.infrastructure.credentials")) ? `<button type="button" class="secondary" aria-controls="${id}"
      data-edit="${tr("Edit")}" data-cancel="${tr("Cancel")}">${tr("Edit")}</button>` : ""}
  </div>`;
}

function installSecretFields() {
  for (const field of document.querySelectorAll("[data-secret-field]")) {
    const button = field.querySelector("button");
    const input = field.querySelector("input");
    if (!button || !input || !input.form) continue;
    const mask = input.placeholder;
    const restore = input.form.querySelector<HTMLInputElement>('[name="useDeploymentToken"]');
    const update = (editing: boolean) => {
      input.value = "";
      input.disabled = !editing;
      input.placeholder = editing ? "" : mask;
      button.textContent = editing ? button.dataset.cancel! : button.dataset.edit!;
      button.disabled = !!restore?.checked;
    };
    button.addEventListener("click", () => {
      const editing = input.disabled;
      update(editing);
      if (editing) input.focus();
      else input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    restore?.addEventListener("change", () => update(false));
    update(false);
  }
}

export const secretFieldScript = ";(" + installSecretFields.toString() + ")();";
