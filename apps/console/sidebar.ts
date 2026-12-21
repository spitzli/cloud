// The server opens the active group by default. Only a deliberate change
// should override that default, never a toggle queued while parsing <details>.
function restoreSidebar() {
  const sidebar = document.querySelector("nav.sidebar");
  if (!sidebar) return;
  for (const group of sidebar.querySelectorAll<HTMLDetailsElement>("details[data-nav-group]")) {
    const key = "spitzli.sidebar.v1." + group.dataset.navGroup;
    try {
      const preference = localStorage.getItem(key);
      if (preference === "open" || preference === "closed") group.open = preference === "open";
    } catch { /* Storage is optional. Native disclosure still works. */ }
    new MutationObserver(() => {
      try { localStorage.setItem(key, group.open ? "open" : "closed"); }
      catch { /* A restricted browser may block writes. */ }
    }).observe(group, { attributes: true, attributeFilter: ["open"] });
  }

  // Keep the mobile menu visible on reload, but close it on a new navigation.
  const menu = document.getElementById("toggle-nav");
  if (!(menu instanceof HTMLInputElement)) return;
  const key = "spitzli.sidebar.v1.mobile";
  try {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (nav?.type === "reload") menu.checked = sessionStorage.getItem(key) === "open";
    else sessionStorage.removeItem(key);
  } catch { /* Use the default mobile state. */ }
  menu.addEventListener("change", () => {
    try { sessionStorage.setItem(key, menu.checked ? "open" : "closed"); }
    catch { /* The menu also works without storage. */ }
  });
}

export const sidebarScript = ";(" + restoreSidebar.toString() + ")();\n";
