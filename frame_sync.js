// Distraction Control — Per-Frame Redirect Guard & Zero-Delay Overlay Neutralizer (ISOLATED world)
// Runs at document_start in ALL frames (including cross-origin video player iframes) so:
//   1. redirect_guard.js knows whether blocking is enabled for the top-level tab site.
//   2. Invisible click-hijack overlays are neutralized INSTANTLY (no 250ms delay).
//   3. Clicking an overlay that slipped through immediately forwards the click to the real button underneath.

(() => {
  if (window.__dcFrameSyncInstalled) return;
  window.__dcFrameSyncInstalled = true;

  let topHostname = location.hostname || "";
  let cachedSettings = null;
  let overlayObserver = null;
  let replayingClick = false;

  const OWN_ROOT_IDS = new Set(["dc-extension-root", "dc-panel-root"]);
  const COSMETIC_STYLE_ID = "dc-cosmetic-shield-style";

  // Brave-style instant CSS cosmetic rules injected into EVERY frame before layout/clicks.
  const COSMETIC_SHIELD_CSS = `
    div[style*="z-index: 2147483647"][style*="position: fixed"][style*="cursor: pointer"]:empty,
    div[style*="z-index:2147483647"][style*="position:fixed"][style*="cursor:pointer"]:empty,
    div[style*="z-index: 2147483647"][style*="position: absolute"][style*="cursor: pointer"]:empty,
    div[style*="z-index:2147483647"][style*="position:absolute"][style*="cursor:pointer"]:empty,
    a[style*="z-index: 2147483647"][style*="position: fixed"]:empty,
    a[style*="z-index:2147483647"][style*="position:fixed"]:empty,
    iframe[sandbox*="allow-popups"][style*="z-index: 2147483647"],
    iframe[sandbox*="allow-popups"][style*="z-index:2147483647"] {
      display: none !important;
      pointer-events: none !important;
      visibility: hidden !important;
    }
  `;

  function applyCosmeticShieldStyle(enabled) {
    const existing = document.getElementById(COSMETIC_STYLE_ID);
    if (!enabled) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;
    const parent = document.head || document.documentElement;
    if (!parent) return;
    const style = document.createElement("style");
    style.id = COSMETIC_STYLE_ID;
    style.textContent = COSMETIC_SHIELD_CSS;
    parent.appendChild(style);
  }

  function isRedirectBlockingEnabled(settings, host) {
    if (!settings || !settings.autoHideEnabled) return false;
    const cats = settings.categories || {};
    if (cats.redirects === false) return false;
    const disabled = settings.disabledAutoHideSites || {};
    if (host && disabled[host]) return false;
    if (location.hostname && disabled[location.hostname]) return false;
    return true;
  }

  function isOverlayNeutralizationEnabled() {
    if (!cachedSettings || !cachedSettings.autoHideEnabled) return false;
    const cats = cachedSettings.categories || {};
    if (cats.modals === false && cats.redirects === false) return false;
    const disabled = cachedSettings.disabledAutoHideSites || {};
    if (topHostname && disabled[topHostname]) return false;
    if (location.hostname && disabled[location.hostname]) return false;
    return true;
  }

  function isPickerActive() {
    try {
      return document.documentElement && document.documentElement.getAttribute("data-dc-picker-active") === "1";
    } catch {
      return false;
    }
  }

  function isOwnElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (OWN_ROOT_IDS.has(el.id)) return true;
    if (el.closest && (el.closest("#dc-extension-root") || el.closest("#dc-panel-root"))) return true;
    return false;
  }

  function isTransparentBackground(style) {
    if (parseFloat(style.opacity) <= 0.05) return true;
    const bg = style.backgroundColor || "";
    if (!bg || bg === "transparent") return true;
    const m = bg.match(/^rgba\(\s*\d+,\s*\d+,\s*\d+,\s*([0-9.]+)\s*\)$/);
    return Boolean(m && parseFloat(m[1]) <= 0.05);
  }

  function isClickHijackOverlay(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.getAttribute("data-dc-auto-hidden") === "1") return false;
    if (isOwnElement(el)) return false;

    const tag = el.tagName.toLowerCase();
    if (tag !== "div" && tag !== "a" && tag !== "span") return false;

    let style;
    try {
      style = getComputedStyle(el);
    } catch {
      return false;
    }

    if (style.display === "none" || style.pointerEvents === "none") return false;
    if (style.position !== "fixed" && style.position !== "absolute") return false;

    const zIndex = parseInt(style.zIndex, 10);
    if (Number.isNaN(zIndex) || zIndex < 50) return false;
    if (!isTransparentBackground(style)) return false;

    // Must be empty of visible text and real media/controls so we never hide real buttons or players.
    if (el.children.length > 0) return false;
    if ((el.textContent || "").trim().length > 0) return false;

    // Ignore tiny 0x0 or 1x1 tracking pixels.
    const rect = el.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return false;

    const coversMostViewport =
      style.position === "fixed" &&
      rect.width >= window.innerWidth * 0.6 &&
      rect.height >= window.innerHeight * 0.6;

    // Case A: Empty invisible fixed overlay covering most of the viewport/player (e.g. vidfast.vc z-index: 998).
    if (coversMostViewport) return true;

    // Case B: High-z-index invisible overlay (e.g. framextv.app z-index: 2147483647 click-hijack divs).
    if (zIndex >= 1000000) return true;

    // Case C: Medium-z-index invisible overlay explicitly masquerading as clickable.
    if (zIndex >= 9999 && style.cursor === "pointer") return true;

    return false;
  }

  function isFloatingAdIframe(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.tagName.toLowerCase() !== "iframe") return false;
    if (el.getAttribute("data-dc-auto-hidden") === "1") return false;
    if (isOwnElement(el)) return false;
    const sandbox = el.getAttribute("sandbox") || "";
    if (!sandbox.includes("allow-popups")) return false;

    try {
      const style = getComputedStyle(el);
      const zIndex = parseInt(style.zIndex, 10);
      return style.position === "fixed" && !Number.isNaN(zIndex) && zIndex >= 1000000;
    } catch {
      return false;
    }
  }

  function neutralizeElement(el) {
    if (!el || el.getAttribute("data-dc-auto-hidden") === "1") return false;
    const prevDisplay = el.style.getPropertyValue("display");
    el.setAttribute("data-dc-auto-hidden", "1");
    el.setAttribute("data-dc-auto-category", "modals");
    if (prevDisplay) el.setAttribute("data-dc-prev-display", prevDisplay);
    el.style.setProperty("pointer-events", "none", "important");
    el.style.setProperty("display", "none", "important");
    return true;
  }

  function scanNodeForOverlays(root) {
    if (!root || root.nodeType !== Node.ELEMENT_NODE) return;
    if (isOwnElement(root)) return;

    if (isFloatingAdIframe(root) || isClickHijackOverlay(root)) {
      neutralizeElement(root);
      return;
    }

    if (!root.querySelectorAll) return;
    const candidates = root.querySelectorAll('iframe[sandbox*="allow-popups"], div, a');
    for (const el of candidates) {
      if (isFloatingAdIframe(el) || isClickHijackOverlay(el)) {
        neutralizeElement(el);
      }
    }
  }

  function ensureOverlayObserver() {
    if (overlayObserver || !document.documentElement) return;
    overlayObserver = new MutationObserver((mutations) => {
      if (!isOverlayNeutralizationEnabled() || isPickerActive()) return;
      for (const m of mutations) {
        if (m.type === "childList") {
          for (const node of m.addedNodes) {
            if (node.nodeType === Node.ELEMENT_NODE) {
              scanNodeForOverlays(node);
            }
          }
        } else if (m.type === "attributes" && m.target && m.target.nodeType === Node.ELEMENT_NODE) {
          if (isFloatingAdIframe(m.target) || isClickHijackOverlay(m.target)) {
            neutralizeElement(m.target);
          }
        }
      }
    });

    overlayObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class"],
    });
  }

  // Instant click-through fallback: if a user clicks a transparent hijack overlay
  // before the observer neutralized it, hide it and immediately click the real control underneath.
  function onCapturePointerOrClick(e) {
    if (replayingClick || !e || !e.isTrusted) return;
    if (!isOverlayNeutralizationEnabled() || isPickerActive()) return;

    const target = e.target;
    if (!isClickHijackOverlay(target)) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    // Hide any stacked hijack overlays at the same click coordinates.
    let guard = 0;
    let current = target;
    while (current && guard < 8 && isClickHijackOverlay(current)) {
      neutralizeElement(current);
      current = document.elementFromPoint(e.clientX, e.clientY);
      guard += 1;
    }

    // Forward the click once on the actual 'click' event so Play/Pause & Fullscreen respond on click #1.
    if (e.type === "click" && current && !isOwnElement(current)) {
      replayingClick = true;
      try {
        current.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: e.clientX,
            clientY: e.clientY,
          })
        );
      } catch {
        // Ignore replay failures.
      } finally {
        replayingClick = false;
      }

      if (window.top !== window) {
        try {
          chrome.runtime
            .sendMessage({
              type: "FRAME_REDIRECT_BLOCKED",
              detail: { reason: "hijack-overlay-neutralized", url: location.href },
            })
            .catch(() => {});
        } catch {
          // Ignore.
        }
      }
    }
  }

  for (const evt of ["pointerdown", "mousedown", "click"]) {
    window.addEventListener(evt, onCapturePointerOrClick, { capture: true, passive: false });
  }

  function applyAttr() {
    const root = document.documentElement;
    if (!root) return;
    if (isRedirectBlockingEnabled(cachedSettings, topHostname)) {
      root.setAttribute("data-dc-block-redirects", "1");
    } else {
      root.removeAttribute("data-dc-block-redirects");
    }

    const neutralize = isOverlayNeutralizationEnabled();
    applyCosmeticShieldStyle(neutralize);
    if (neutralize) {
      ensureOverlayObserver();
      scanNodeForOverlays(root);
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
        chrome.runtime
          .sendMessage({
            type: "FRAME_REDIRECT_BLOCKED",
            detail: e && e.detail ? e.detail : null,
          })
          .catch(() => {});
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

  if (!document.documentElement) {
    document.addEventListener("DOMContentLoaded", applyAttr, { once: true });
  }

  refresh();
})();
