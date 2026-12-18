// A disclosure stays usable before enhancement and in browsers without dialog.
// This function is also serialized into the Bun panels' same-origin script.
// Keep all browser dependencies local to the function.
export function enhanceDialog(
  details: HTMLDetailsElement,
  cancelLabel = 'Cancel',
  closeLabel = 'Close',
) {
  const summary = details.querySelector('summary');
  if (!summary || typeof HTMLDialogElement === 'undefined' || !HTMLDialogElement.prototype.showModal) return;
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'sz-button sz-dialog-trigger';
  trigger.dataset.variant = details.hasAttribute('data-primary') ? 'primary' : 'secondary';
  trigger.textContent = summary.textContent;
  trigger.setAttribute('aria-haspopup', 'dialog');
  const dialog = document.createElement('dialog');
  dialog.className = 'sz-dialog';
  dialog.dataset.mode = details.hasAttribute('data-confirm') ? 'confirm' : 'drawer';
  const heading = document.createElement('h2');
  heading.textContent = summary.textContent;
  heading.id = 'dialog-' + crypto.getRandomValues(new Uint32Array(2)).join('-');
  dialog.setAttribute('aria-labelledby', heading.id);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'sz-dialog-close';
  close.textContent = '×';
  close.setAttribute('aria-label', closeLabel);
  close.onclick = () => dialog.close();
  const header = document.createElement('div');
  header.className = 'sz-dialog-header';
  header.append(heading, close);
  const body = document.createElement('div');
  body.className = 'sz-dialog-body';
  for (const child of Array.from(details.childNodes)) {
    if (child !== summary) body.append(child);
  }
  dialog.append(header, body);
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'sz-button';
  cancel.dataset.variant = 'secondary';
  cancel.textContent = cancelLabel;
  cancel.onclick = () => dialog.close();
  const actions = document.createElement('div');
  actions.className = 'sz-dialog-actions';
  actions.append(cancel);
  const submit = body.querySelector<HTMLButtonElement>('form[method="post"] button[type="submit"],form[method="dialog"] button[type="submit"]');
  if (submit) {
    // Preserve native validation, submitter name/value and the original form.
    submit.before(actions);
    actions.append(submit);
  } else body.append(actions);
  details.hidden = true;
  details.after(trigger, dialog);
  trigger.onclick = () => dialog.showModal();
  dialog.onclose = () => trigger.focus();
  if (details.open) dialog.showModal();
  return {
    trigger, dialog,
    destroy() {
      dialog.onclose = null;
      dialog.close();
      if (submit) actions.before(submit);
      actions.remove();
      details.append(...Array.from(body.childNodes));
      details.hidden = false;
      trigger.remove();
      dialog.remove();
    },
  };
}
