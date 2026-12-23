// Distraction Control — Per-Frame Redirect Guard Sync (ISOLATED world)
// Runs at document_start in ALL frames (including cross-origin video player iframes)
// so redirect_guard.js knows whether blocking is enabled for the top-level tab site.

(() => {
  if (window.__dcFrameSyncInstalled) return;
  window.__dcFrameSyncInstalled = true;

  let topHostname = location.hostname || "";
  let cachedSettings = null;

  function isRedirectBlockingEnabled(settings, host) {
    if (!settings || !settings.autoHideEnabled) return false;
    const cats = settings.categories || {};
    if (cats.redirects === false) return false;
    const disabled = settings.disabledAutoHideSites || {};
    if (host && disabled[host]) return false;
    if (location.hostname && disabled[location.hostname]) return false;
    return true;
  }

  function applyAttr() {
    const root = document.documentElement;
    if (!root) return;
    if (isRedirectBlockingEnabled(cachedSettings, topHostname)) {
      root.setAttribute("data-dc-block-redirects", "1");
    } else {
      root.removeAttribute("data-dc-block-redirects");
    }
  }

  async function refresh() {
    try {
      const data = await chrome.storage.local.get(["settings"]);
      cachedSettings = data && data.settings ? data.settings : null;
    } catch {
      cachedSettings = null;
    }

    if (window.top !== window) {
      try {
        const res = await chrome.runtime.sendMessage({ type: "GET_TOP_HOST" });
        if (res && res.hostname) {
          topHostname = res.hostname;
        }
      } catch {
        // Fallback to current frame hostname.
      }
    }

    applyAttr();
  }

  // Forward redirect-blocked events from subframes so the top-frame badge/panel updates.
  if (window.top !== window) {
    window.addEventListener("dc-redirect-blocked", (e) => {
      try {
        chrome.runtime.sendMessage({
          type: "FRAME_REDIRECT_BLOCKED",
          detail: e && e.detail ? e.detail : null,
        }).catch(() => {});
      } catch {
        // Ignore.
      }
    });
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes.settings) return;
    cachedSettings = changes.settings.newValue || null;
    applyAttr();
  });

  // In case documentElement isn't created yet at the very start of document_start.
  if (!document.documentElement) {
    document.addEventListener("DOMContentLoaded", applyAttr, { once: true });
  }

  refresh();
})();
