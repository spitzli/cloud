import { enhanceDialog } from "@spitzli/ui/dialog";

// Serialized alongside the clipboard handler at /copy.js. Only enhance
// marked forms and local form links. All mutations remain normal form posts.
function installDialogs(enhance: typeof enhanceDialog) {
  if (typeof HTMLDialogElement === "undefined" || !HTMLDialogElement.prototype.showModal) return;

  const english = document.documentElement.lang === "en";
  function disclosure(title: string) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = title;
    details.append(summary);
    return details;
  }

  for (const form of document.querySelectorAll<HTMLFormElement>("form[data-drawer]")) {
    const details = disclosure(form.dataset.drawer!);
    form.before(details);
    details.append(form);
  }
  for (const details of document.querySelectorAll("main details")) {
    if (!(details instanceof HTMLDetailsElement) || details.closest("[data-inline]") || !details.querySelector("form")) continue;
    const result = enhance(details, english ? "Cancel" : "Abbrechen", english ? "Close" : "Schließen");
    if (result && details.hasAttribute("data-primary")) {
      const plus = document.createElement("span");
      plus.className = "sz-icon";
      plus.dataset.icon = "plus";
      plus.setAttribute("aria-hidden", "true");
      result.trigger.prepend(plus);
      document.querySelector(".page-actions")?.append(result.trigger);
    }
  }

  // Fetch only the marked form fragment from the same route used without JS.
  // Never follow a sign-in redirect or insert a complete response into the page.
  for (const link of document.querySelectorAll<HTMLAnchorElement>("a[data-drawer-link]")) {
    link.addEventListener("click", event => {
      if (event.ctrlKey || event.shiftKey || event.metaKey || event.altKey || link.origin !== location.origin) return;
      event.preventDefault();
      if (link.hasAttribute("aria-busy")) return;
      const controller = new AbortController();
      let active: ReturnType<typeof enhance>;
      let previous: HTMLDetailsElement | undefined;
      const load = async (url: URL) => {
        link.setAttribute("aria-busy", "true");
        try {
          const response = await fetch(url, { mode: "same-origin", redirect: "error", signal: controller.signal });
          if (!response.ok) throw new Error();
          const doc = new DOMParser().parseFromString(await response.text(), "text/html");
          if (controller.signal.aborted) return;
          const fragment = doc.querySelector("[data-drawer-content]");
          if (!fragment) throw new Error();
          const details = disclosure(doc.querySelector("h1")!.textContent);
          const picker = fragment.querySelector<HTMLFormElement>('form[method="get"]');
          picker?.addEventListener("submit", event => {
            event.preventDefault();
            if (link.hasAttribute("aria-busy")) return;
            const next = new URL(link.href);
            const offering = new FormData(picker).get("offering");
            if (typeof offering !== "string") return;
            next.searchParams.set("offering", offering);
            void load(next);
          });
          details.append(fragment);
          if (active) {
            active.dialog.onclose = null;
            active.destroy();
            previous?.remove();
          }
          previous = details;
          link.after(details);
          active = enhance(details, english ? "Cancel" : "Abbrechen", english ? "Close" : "Schließen");
          if (!active) throw new Error();
          active.trigger.hidden = true;
          active.dialog.onclose = () => {
            controller.abort();
            active?.destroy();
            details.remove();
            link.focus();
          };
          active.dialog.showModal();
        } catch {
          if (!controller.signal.aborted) location.assign(url);
        } finally {
          link.removeAttribute("aria-busy");
        }
      };
      void load(new URL(link.href));
    });
  }
}

// A manual popover stays above scrolling drawers. Escape dismisses help
// before the browser gets a chance to cancel the surrounding dialog.
function installHelp() {
  const wrappers = document.querySelectorAll<HTMLElement>(".help");
  if (!wrappers.length) return;
  let active: HTMLElement | undefined;
  let pinned = false;
  function close() {
    active?.hidePopover();
    active = undefined;
    pinned = false;
  }
  for (const wrapper of wrappers) {
    const button = wrapper.querySelector("button")!;
    const tip = wrapper.querySelector<HTMLElement>('[role="tooltip"]')!;
    function show() {
      if (active === tip) return;
      close();
      tip.showPopover();
      active = tip;
    }
    wrapper.addEventListener("pointerenter", event => {
      if (event.pointerType === "mouse") show();
    });
    wrapper.addEventListener("pointerleave", () => {
      if (active === tip && !pinned && !button.matches(":focus-visible")) close();
    });
    button.addEventListener("focus", show);
    button.addEventListener("blur", () => { if (active === tip) close(); });
    button.addEventListener("click", () => {
      if (active === tip && pinned) return close();
      show();
      pinned = true;
    });
  }
  document.addEventListener("pointerdown", event => {
    if (active && !active.parentElement?.contains(event.target as Node)) close();
  });
  document.addEventListener("keydown", event => {
    if (active && event.key === "Escape") {
      event.preventDefault();
      close();
    }
  });
  document.addEventListener("close", close, true);
}

export const dialogScript = `(${installHelp.toString()})();(${installDialogs.toString()})(${enhanceDialog.toString()});`;
