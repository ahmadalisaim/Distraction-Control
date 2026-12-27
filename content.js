// Distraction Control — Content Script
// Safari-inspired "Hide Distracting Items" picker + optional Auto-Hide engine.

(() => {
  if (window.__distractionControlLoaded) return;
  window.__distractionControlLoaded = true;

  const HOSTNAME = location.hostname || "local";
  const SHADOW_HOST_ID = "dc-extension-root";
  const MANUAL_STYLE_ID = "dc-manual-hide-style";
  const SCROLL_UNLOCK_STYLE_ID = "dc-scroll-unlock-style";
  const PEEK_STYLE_ID = "dc-peek-preview-style";

  const DEFAULT_SETTINGS = {
    autoHideEnabled: false,
    preferRejectCookies: false,
    categories: {
      cookies: true,
      modals: true,
      widgets: true,
      promos: true,
      redirects: true,
    },
    disabledAutoHideSites: {},
  };

  let settings = structuredClone(DEFAULT_SETTINGS);
  let manualRules = [];
  let pickerActive = false;
  let autoHidePausedForSession = false;
  let blockedRedirectsCount = 0;

  let hoveredEl = null;
  let lockedEl = null;
  const selectionHistory = []; // Child elements saved when expanding via Parent ↑
  const undoStack = []; // { selector, label, createdAt }
  let lastContextTarget = null;
  let lastContextX = 0;
  let lastContextY = 0;
  let peekSelector = null;

  let shadowHost = null;
  let shadowRoot = null;
  let ui = null;
  let toastTimer = null;
  let toastVisible = false;

  let mutationObserver = null;
  let autoHideTimer = null;
  let animCanvas = null;
  let animCtx = null;
  let animRafId = null;
  let activeParticles = [];

  function prefersReducedMotion() {
    try {
      return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Storage helpers
  // ---------------------------------------------------------------------------

  function normalizeSettings(raw) {
    const merged = {
      autoHideEnabled: Boolean(raw && raw.autoHideEnabled),
      preferRejectCookies: Boolean(raw && raw.preferRejectCookies),
      categories: {
        cookies: raw && raw.categories && typeof raw.categories.cookies === "boolean" ? raw.categories.cookies : true,
        modals: raw && raw.categories && typeof raw.categories.modals === "boolean" ? raw.categories.modals : true,
        widgets: raw && raw.categories && typeof raw.categories.widgets === "boolean" ? raw.categories.widgets : true,
        promos: raw && raw.categories && typeof raw.categories.promos === "boolean" ? raw.categories.promos : true,
        redirects:
          raw && raw.categories && typeof raw.categories.redirects === "boolean" ? raw.categories.redirects : true,
      },
      disabledAutoHideSites:
        raw && raw.disabledAutoHideSites && typeof raw.disabledAutoHideSites === "object"
          ? { ...raw.disabledAutoHideSites }
          : {},
    };
    return merged;
  }

  async function loadStateFromStorage() {
    try {
      const data = await chrome.storage.local.get(["siteRules", "settings"]);
      const allRules = data.siteRules && typeof data.siteRules === "object" ? data.siteRules : {};
      manualRules = Array.isArray(allRules[HOSTNAME]) ? allRules[HOSTNAME].slice() : [];
      settings = normalizeSettings(data.settings);
    } catch {
      manualRules = [];
      settings = structuredClone(DEFAULT_SETTINGS);
    }
  }

  async function saveManualRules() {
    try {
      const data = await chrome.storage.local.get(["siteRules"]);
      const allRules = data.siteRules && typeof data.siteRules === "object" ? data.siteRules : {};
      if (manualRules.length > 0) {
        allRules[HOSTNAME] = manualRules;
      } else {
        delete allRules[HOSTNAME];
      }
      await chrome.storage.local.set({ siteRules: allRules });
    } catch {
      // Extension context may be invalidated after reload.
    }
  }

  // ---------------------------------------------------------------------------
  // Manual CSS rules & scroll-lock recovery
  // ---------------------------------------------------------------------------

  function ensureStyleParent() {
    return document.head || document.documentElement;
  }

  function applyManualHideStyle() {
    const existing = document.getElementById(MANUAL_STYLE_ID);
    const validSelectors = [];
    for (const rule of manualRules) {
      if (!rule || !rule.selector) continue;
      if (peekSelector && rule.selector === peekSelector) continue;
      try {
        document.querySelector(rule.selector);
        validSelectors.push(rule.selector);
      } catch {
        // Skip invalid selector safely.
      }
    }

    if (validSelectors.length === 0) {
      if (existing) existing.remove();
      return;
    }

    const css = `${validSelectors.join(",\n")} {\n  display: none !important;\n}`;
    if (existing) {
      if (existing.textContent !== css) existing.textContent = css;
    } else {
      const style = document.createElement("style");
      style.id = MANUAL_STYLE_ID;
      style.textContent = css;
      ensureStyleParent().appendChild(style);
    }
  }

  function maybeUnlockScroll() {
    try {
      const htmlStyle = getComputedStyle(document.documentElement);
      const bodyStyle = document.body ? getComputedStyle(document.body) : null;
      const htmlLocked = htmlStyle.overflow === "hidden" || htmlStyle.overflowY === "hidden";
      const bodyLocked = bodyStyle && (bodyStyle.overflow === "hidden" || bodyStyle.overflowY === "hidden");

      if (htmlLocked || bodyLocked) {
        if (!document.getElementById(SCROLL_UNLOCK_STYLE_ID)) {
          const style = document.createElement("style");
          style.id = SCROLL_UNLOCK_STYLE_ID;
          style.textContent = "html, body { overflow: auto !important; }";
          ensureStyleParent().appendChild(style);
        }
      }
    } catch {
      // Ignore layout/style read failures.
    }
  }

  function removeScrollUnlockStyle() {
    const existing = document.getElementById(SCROLL_UNLOCK_STYLE_ID);
    if (existing) existing.remove();
  }

  function countManualMatched() {
    let count = 0;
    const seen = new Set();
    for (const rule of manualRules) {
      if (!rule || !rule.selector) continue;
      try {
        const matches = document.querySelectorAll(rule.selector);
        for (const el of matches) {
          if (!seen.has(el)) {
            seen.add(el);
            count += 1;
          }
        }
      } catch {
        // Ignore invalid selector.
      }
    }
    return count;
  }

  function getAutoHiddenBreakdown() {
    const breakdown = { cookies: 0, modals: 0, widgets: 0, promos: 0 };
    const nodes = document.querySelectorAll('[data-dc-auto-hidden="1"]');
    for (const el of nodes) {
      const cat = el.getAttribute("data-dc-auto-category");
      if (cat && Object.prototype.hasOwnProperty.call(breakdown, cat)) {
        breakdown[cat] += 1;
      }
    }
    return breakdown;
  }

  function countAutoHidden() {
    return document.querySelectorAll('[data-dc-auto-hidden="1"]').length;
  }

  function syncDocumentGuardAttrs() {
    const root = document.documentElement;
    if (!root) return;

    if (pickerActive) {
      root.setAttribute("data-dc-picker-active", "1");
    } else {
      root.removeAttribute("data-dc-picker-active");
    }

    const blockRedirects = isAutoHideActiveOnSite() && Boolean(settings.categories.redirects);
    if (blockRedirects) {
      root.setAttribute("data-dc-block-redirects", "1");
    } else {
      root.removeAttribute("data-dc-block-redirects");
    }

    if (window.__dcPickerGuard) {
      window.__dcPickerGuard.active = pickerActive;
    }
  }

  function notifyBadge() {
    const total = manualRules.length + countAutoHidden() + blockedRedirectsCount;
    try {
      chrome.runtime.sendMessage({ type: "UPDATE_BADGE", count: total }).catch(() => {});
    } catch {
      // Context invalidated.
    }
  }

  // ---------------------------------------------------------------------------
  // Selector generation & human-friendly labels
  // ---------------------------------------------------------------------------

  const UTILITY_CLASS_RE =
    /^(active|open|opened|show|shown|visible|hidden|fade|in|out|is-|js-|has-|no-|ng-|css-[a-z0-9]{5,}|sc-[a-zA-Z0-9]{5,}|emotion-|Mui[A-Z]|_[a-zA-Z0-9]{6,}|[a-z]+__[a-zA-Z0-9]{5,})/i;
  const RANDOM_TOKEN_RE = /([a-f0-9]{8,}|\d{5,}|^[a-z]{1,2}-[a-z0-9]{6,}$)/i;

  function isForbiddenTarget(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return true;
    const tag = el.tagName.toLowerCase();
    if (tag === "html" || tag === "body" || tag === "head" || tag === "script" || tag === "style") {
      return true;
    }
    if (el.id === SHADOW_HOST_ID || el.id === PANEL_HOST_ID) {
      return true;
    }
    if (shadowHost && (el === shadowHost || shadowHost.contains(el))) {
      return true;
    }
    if (panelHost && (el === panelHost || panelHost.contains(el))) {
      return true;
    }
    return false;
  }

  function isUniqueSelector(sel) {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  }

  function getStableClasses(el) {
    if (!el.classList || el.classList.length === 0) return [];
    const result = [];
    for (const cls of el.classList) {
      if (!cls || cls.length < 2 || cls.length > 48) continue;
      if (cls.includes(":") || cls.includes("/") || cls.includes("[") || cls.includes("]")) continue;
      if (UTILITY_CLASS_RE.test(cls)) continue;
      if (RANDOM_TOKEN_RE.test(cls)) continue;
      result.push(cls);
      if (result.length >= 3) break;
    }
    return result;
  }

  function escapeAttrValue(val) {
    return String(val).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }

  function buildElementSegment(el) {
    const tag = el.tagName.toLowerCase();
    if (el.id && !RANDOM_TOKEN_RE.test(el.id)) {
      return `${tag}#${CSS.escape(el.id)}`;
    }
    const classes = getStableClasses(el);
    if (classes.length > 0) {
      return `${tag}.${classes.slice(0, 2).map((c) => CSS.escape(c)).join(".")}`;
    }
    return tag;
  }

  function getNthOfTypeSelector(el) {
    const tag = el.tagName.toLowerCase();
    const parent = el.parentElement;
    if (!parent) return tag;
    let index = 1;
    let sibling = el.previousElementSibling;
    while (sibling) {
      if (sibling.tagName === el.tagName) index += 1;
      sibling = sibling.previousElementSibling;
    }
    let sameTagCount = index;
    sibling = el.nextElementSibling;
    while (sibling) {
      if (sibling.tagName === el.tagName) sameTagCount += 1;
      sibling = sibling.nextElementSibling;
    }
    return sameTagCount > 1 ? `${tag}:nth-of-type(${index})` : tag;
  }

  function generateSelector(el) {
    if (isForbiddenTarget(el)) return "";

    const tag = el.tagName.toLowerCase();

    // 1. Prefer stable unique #id
    if (el.id && !RANDOM_TOKEN_RE.test(el.id)) {
      const idSel = `#${CSS.escape(el.id)}`;
      if (isUniqueSelector(idSel)) return idSel;
    }

    // 2. Prefer stable data-testid / aria-label
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id");
    if (testId && testId.length < 64 && !RANDOM_TOKEN_RE.test(testId)) {
      const attrSel = `${tag}[data-testid="${escapeAttrValue(testId)}"]`;
      if (isUniqueSelector(attrSel)) return attrSel;
    }

    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.length >= 3 && ariaLabel.length <= 48 && !/\d{4,}/.test(ariaLabel)) {
      const ariaSel = `${tag}[aria-label="${escapeAttrValue(ariaLabel)}"]`;
      if (isUniqueSelector(ariaSel)) return ariaSel;
    }

    // 3. Prefer unique tag.class combo
    const classes = getStableClasses(el);
    if (classes.length > 0) {
      for (let count = 1; count <= classes.length; count += 1) {
        const clsSel = `${tag}.${classes.slice(0, count).map((c) => CSS.escape(c)).join(".")}`;
        if (isUniqueSelector(clsSel)) return clsSel;
      }
    }

    // 4. Ancestor chain up to 5 levels
    const parts = [];
    let current = el;
    let depth = 0;
    while (current && !isForbiddenTarget(current) && depth < 5) {
      if (current.id && !RANDOM_TOKEN_RE.test(current.id)) {
        const anchored = `#${CSS.escape(current.id)}${parts.length ? " > " + parts.join(" > ") : ""}`;
        if (isUniqueSelector(anchored)) return anchored;
      }
      const nthSeg = getNthOfTypeSelector(current);
      const clsSeg = buildElementSegment(current);
      parts.unshift(nthSeg !== current.tagName.toLowerCase() ? nthSeg : clsSeg);

      const candidate = parts.join(" > ");
      if (isUniqueSelector(candidate)) return candidate;

      current = current.parentElement;
      depth += 1;
    }

    // 5. Fallback including possibly random ID if unique
    if (el.id) {
      const fallbackId = `#${CSS.escape(el.id)}`;
      if (isUniqueSelector(fallbackId)) return fallbackId;
    }

    return parts.join(" > ") || buildElementSegment(el);
  }

  function getCompactTagString(el) {
    const tag = el.tagName.toLowerCase();
    if (el.id) return `${tag}#${el.id.slice(0, 24)}`;
    const classes = getStableClasses(el);
    if (classes.length > 0) return `${tag}.${classes[0].slice(0, 24)}`;
    return tag;
  }

  function getElementLabel(el) {
    const compact = getCompactTagString(el);
    const haystack = [
      el.id || "",
      typeof el.className === "string" ? el.className : "",
      el.getAttribute("aria-label") || "",
      el.getAttribute("role") || "",
    ]
      .join(" ")
      .toLowerCase();

    if (/cookie|consent|gdpr|onetrust|cookiebot|didomi|osano|klaro/.test(haystack)) {
      return `Cookie banner (${compact})`;
    }
    if (/newsletter|subscribe|signup|sign-up/.test(haystack)) {
      return `Signup popup (${compact})`;
    }
    if (/chat|intercom|drift|zendesk|crisp|tidio|hubspot|freshchat/.test(haystack)) {
      return `Chat widget (${compact})`;
    }
    if (/paywall|metered|gate/.test(haystack)) {
      return `Paywall overlay (${compact})`;
    }
    if (/modal|popup|pop-up|dialog|interstitial|lightbox|overlay|backdrop/.test(haystack)) {
      return `Popup (${compact})`;
    }
    if (/banner|promo|toast|notification|sticky/.test(haystack)) {
      return `Banner (${compact})`;
    }
    return compact;
  }

  // ---------------------------------------------------------------------------
  // Shadow DOM Overlay UI (Toolbar, Highlight Box, Confirm Pill, Particles)
  // ---------------------------------------------------------------------------

  function ensureShadowUI() {
    if (shadowHost && shadowHost.isConnected) {
      // Keep overlay last in <html> so it paints above z-index: 2147483647 popups appended after <body>.
      if (document.documentElement.lastElementChild !== shadowHost) {
        document.documentElement.appendChild(shadowHost);
      }
      return;
    }

    shadowHost = document.createElement("div");
    shadowHost.id = SHADOW_HOST_ID;
    shadowHost.style.cssText =
      "all: initial; position: fixed; inset: 0; width: 0; height: 0; z-index: 2147483647; pointer-events: none;";
    shadowRoot = shadowHost.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        all: initial;
        font-family: "Inter", "Segoe UI Variable Text", "Segoe UI Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
      }

      .dc-layer {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 2147483647;
        font-family: "Inter", "Segoe UI Variable Text", "Segoe UI Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
      }

      .dc-shield {
        position: fixed;
        inset: 0;
        width: 100vw;
        height: 100vh;
        display: none;
        pointer-events: auto;
        cursor: crosshair;
        background: transparent;
      }

      .dc-shield.is-active {
        display: block;
      }

      .dc-canvas {
        position: fixed;
        inset: 0;
        width: 100vw;
        height: 100vh;
        pointer-events: none;
      }

      .dc-highlight {
        position: fixed;
        display: none;
        pointer-events: none;
        border: 1.5px solid #0A84FF;
        background: rgba(10, 132, 255, 0.12);
        border-radius: 7px;
        box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.35), 0 8px 24px rgba(10, 132, 255, 0.18);
        transition: top 55ms ease-out, left 55ms ease-out, width 55ms ease-out, height 55ms ease-out;
        box-sizing: border-box;
      }

      .dc-highlight.is-locked {
        background: rgba(10, 132, 255, 0.1);
        border-color: #0A84FF;
        box-shadow:
          0 0 0 9999px rgba(0, 0, 0, 0.36),
          0 0 0 3px rgba(10, 132, 255, 0.32),
          0 12px 32px rgba(0, 0, 0, 0.28);
      }

      .dc-reticle {
        position: absolute;
        width: 10px;
        height: 10px;
        border-color: #0A84FF;
        border-style: solid;
        border-width: 0;
        pointer-events: none;
        transition: transform 120ms ease;
      }

      .dc-reticle.is-tl {
        top: -2px;
        left: -2px;
        border-top-width: 3px;
        border-left-width: 3px;
        border-top-left-radius: 6px;
      }

      .dc-reticle.is-tr {
        top: -2px;
        right: -2px;
        border-top-width: 3px;
        border-right-width: 3px;
        border-top-right-radius: 6px;
      }

      .dc-reticle.is-bl {
        bottom: -2px;
        left: -2px;
        border-bottom-width: 3px;
        border-left-width: 3px;
        border-bottom-left-radius: 6px;
      }

      .dc-reticle.is-br {
        bottom: -2px;
        right: -2px;
        border-bottom-width: 3px;
        border-right-width: 3px;
        border-bottom-right-radius: 6px;
      }

      .dc-highlight.is-locked .dc-reticle {
        border-color: #38a0ff;
      }

      .dc-tag-badge {
        position: absolute;
        top: -28px;
        left: -2px;
        max-width: min(380px, calc(100vw - 24px));
        display: inline-flex;
        align-items: center;
        gap: 5px;
        overflow: hidden;
        white-space: nowrap;
        background: rgba(10, 132, 255, 0.96);
        color: #FFFFFF;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11px;
        font-weight: 600;
        line-height: 1.1;
        padding: 4px 9px;
        border-radius: 7px 7px 7px 2px;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.26), inset 0 1px 0 rgba(255, 255, 255, 0.25);
      }

      .dc-tag-badge.is-inside {
        top: 6px;
        left: 6px;
        border-radius: 7px;
      }

      .dc-crumb-parent {
        opacity: 0.78;
        font-weight: 500;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 130px;
      }

      .dc-crumb-sep {
        opacity: 0.65;
      }

      .dc-crumb-target {
        font-weight: 700;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 170px;
      }

      .dc-crumb-dim {
        opacity: 0.88;
        padding-left: 6px;
        border-left: 1px solid rgba(255, 255, 255, 0.32);
        font-variant-numeric: tabular-nums;
        flex-shrink: 0;
      }

      .dc-confirm-pill {
        position: fixed;
        display: none;
        align-items: center;
        gap: 6px;
        padding: 5px;
        background: rgba(24, 24, 28, 0.86);
        backdrop-filter: blur(14px);
        -webkit-backdrop-filter: blur(14px);
        border: 1px solid rgba(255, 255, 255, 0.16);
        border-radius: 999px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.34);
        pointer-events: auto;
        transform: translate(-50%, -50%);
      }

      .dc-hide-btn {
        appearance: none;
        border: none;
        background: #0A84FF;
        color: #FFFFFF;
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
        padding: 7px 16px;
        border-radius: 999px;
        cursor: pointer;
        line-height: 1;
        transition: background 120ms ease, transform 80ms ease;
      }

      .dc-hide-btn:hover {
        background: #2392FF;
      }

      .dc-hide-btn:active {
        transform: scale(0.96);
      }

      .dc-icon-btn {
        appearance: none;
        border: none;
        background: rgba(255, 255, 255, 0.14);
        color: #FFFFFF;
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
        width: 28px;
        height: 28px;
        border-radius: 999px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        line-height: 1;
        transition: background 120ms ease;
      }

      .dc-icon-btn:hover:not(:disabled) {
        background: rgba(255, 255, 255, 0.24);
      }

      .dc-icon-btn:disabled {
        opacity: 0.38;
        cursor: default;
      }

      .dc-toolbar {
        position: fixed;
        top: 14px;
        left: 50%;
        transform: translateX(-50%);
        display: none;
        align-items: center;
        gap: 10px;
        padding: 7px 8px 7px 14px;
        background: rgba(22, 22, 26, 0.88);
        backdrop-filter: blur(16px);
        -webkit-backdrop-filter: blur(16px);
        border: 1px solid rgba(255, 255, 255, 0.16);
        border-radius: 999px;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.32);
        color: #FFFFFF;
        pointer-events: auto;
        white-space: nowrap;
        max-width: calc(100vw - 24px);
      }

      .dc-toolbar.is-visible {
        display: flex;
      }

      .dc-toolbar.is-bottom {
        top: auto;
        bottom: 16px;
      }

      .dc-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #0A84FF;
        box-shadow: 0 0 0 3px rgba(10, 132, 255, 0.28);
        flex-shrink: 0;
      }

      .dc-status {
        font-size: 13px;
        font-weight: 500;
        color: rgba(255, 255, 255, 0.94);
        margin-right: 4px;
      }

      .dc-tool-btn {
        appearance: none;
        border: none;
        background: rgba(255, 255, 255, 0.14);
        color: #FFFFFF;
        font-family: inherit;
        font-size: 12px;
        font-weight: 600;
        padding: 6px 11px;
        border-radius: 999px;
        cursor: pointer;
        line-height: 1;
        transition: background 120ms ease;
      }

      .dc-tool-btn:hover:not(:disabled) {
        background: rgba(255, 255, 255, 0.24);
      }

      .dc-tool-btn:disabled {
        opacity: 0.4;
        cursor: default;
      }

      .dc-done-btn {
        background: #0A84FF;
        padding: 6px 14px;
      }

      .dc-done-btn:hover {
        background: #2392FF;
      }

      .dc-toast {
        position: fixed;
        bottom: 20px;
        left: 50%;
        transform: translate(-50%, 10px);
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 10px 8px 14px;
        background: rgba(22, 22, 26, 0.9);
        backdrop-filter: blur(16px);
        -webkit-backdrop-filter: blur(16px);
        border: 1px solid rgba(255, 255, 255, 0.16);
        border-radius: 999px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.34);
        color: #FFFFFF;
        pointer-events: none;
        opacity: 0;
        visibility: hidden;
        max-width: min(420px, calc(100vw - 28px));
        transition: opacity 160ms ease, transform 180ms cubic-bezier(0.22, 1, 0.36, 1), visibility 160ms ease;
      }

      .dc-toast.is-visible {
        opacity: 1;
        visibility: visible;
        pointer-events: auto;
        transform: translate(-50%, 0);
      }

      .dc-toast-text {
        font-size: 12.5px;
        font-weight: 500;
        color: rgba(255, 255, 255, 0.94);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .dc-toast-undo {
        appearance: none;
        border: none;
        background: #0A84FF;
        color: #FFFFFF;
        font-family: inherit;
        font-size: 12px;
        font-weight: 600;
        padding: 5px 12px;
        border-radius: 999px;
        cursor: pointer;
        flex-shrink: 0;
        line-height: 1.1;
        transition: background 120ms ease;
      }

      .dc-toast-undo:hover {
        background: #2392FF;
      }

      .dc-peek-box {
        position: fixed;
        display: none;
        pointer-events: none;
        border: 2px dashed #0A84FF;
        background: rgba(10, 132, 255, 0.14);
        border-radius: 8px;
        box-shadow: 0 0 0 3px rgba(10, 132, 255, 0.22);
        animation: dc-peek-pulse 1.15s ease-in-out infinite;
        box-sizing: border-box;
      }

      .dc-peek-tag {
        position: absolute;
        top: -24px;
        left: -2px;
        background: #0A84FF;
        color: #FFFFFF;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 10.5px;
        font-weight: 600;
        line-height: 1;
        padding: 4px 8px;
        border-radius: 6px;
        white-space: nowrap;
        max-width: 280px;
        overflow: hidden;
        text-overflow: ellipsis;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
      }

      .dc-peek-tag.is-inside {
        top: 6px;
        left: 6px;
      }

      @keyframes dc-peek-pulse {
        0%, 100% {
          box-shadow: 0 0 0 2px rgba(10, 132, 255, 0.5), 0 0 0 6px rgba(10, 132, 255, 0.16);
        }
        50% {
          box-shadow: 0 0 0 2px rgba(10, 132, 255, 0.9), 0 0 0 10px rgba(10, 132, 255, 0.06);
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .dc-highlight,
        .dc-reticle,
        .dc-hide-btn,
        .dc-icon-btn,
        .dc-tool-btn,
        .dc-toast,
        .dc-toast-undo,
        .dc-peek-box {
          animation: none !important;
          transition: none !important;
        }
      }
    `;

    const layer = document.createElement("div");
    layer.className = "dc-layer";

    const shield = document.createElement("div");
    shield.className = "dc-shield";

    animCanvas = document.createElement("canvas");
    animCanvas.className = "dc-canvas";

    const highlight = document.createElement("div");
    highlight.className = "dc-highlight";

    for (const corner of ["is-tl", "is-tr", "is-bl", "is-br"]) {
      const reticle = document.createElement("span");
      reticle.className = `dc-reticle ${corner}`;
      highlight.appendChild(reticle);
    }

    const tagBadge = document.createElement("div");
    tagBadge.className = "dc-tag-badge";

    const crumbParent = document.createElement("span");
    crumbParent.className = "dc-crumb-parent";
    const crumbSep = document.createElement("span");
    crumbSep.className = "dc-crumb-sep";
    crumbSep.textContent = "›";
    const crumbTarget = document.createElement("span");
    crumbTarget.className = "dc-crumb-target";
    const crumbDim = document.createElement("span");
    crumbDim.className = "dc-crumb-dim";
    tagBadge.append(crumbParent, crumbSep, crumbTarget, crumbDim);
    highlight.appendChild(tagBadge);

    const peekBox = document.createElement("div");
    peekBox.className = "dc-peek-box";
    const peekTag = document.createElement("div");
    peekTag.className = "dc-peek-tag";
    peekBox.appendChild(peekTag);

    const confirmPill = document.createElement("div");
    confirmPill.className = "dc-confirm-pill";

    const pillParentBtn = document.createElement("button");
    pillParentBtn.type = "button";
    pillParentBtn.className = "dc-icon-btn";
    pillParentBtn.title = "Select parent element (ArrowUp)";
    pillParentBtn.textContent = "↑";

    const pillChildBtn = document.createElement("button");
    pillChildBtn.type = "button";
    pillChildBtn.className = "dc-icon-btn";
    pillChildBtn.title = "Select previous child element (ArrowDown)";
    pillChildBtn.textContent = "↓";
    pillChildBtn.disabled = true;

    const hideBtn = document.createElement("button");
    hideBtn.type = "button";
    hideBtn.className = "dc-hide-btn";
    hideBtn.textContent = "Hide";

    const cancelPillBtn = document.createElement("button");
    cancelPillBtn.type = "button";
    cancelPillBtn.className = "dc-icon-btn";
    cancelPillBtn.title = "Cancel selection (Esc)";
    cancelPillBtn.textContent = "×";

    confirmPill.append(pillParentBtn, pillChildBtn, hideBtn, cancelPillBtn);

    const toolbar = document.createElement("div");
    toolbar.className = "dc-toolbar";

    const dot = document.createElement("span");
    dot.className = "dc-dot";

    const status = document.createElement("span");
    status.className = "dc-status";
    status.textContent = "Click an item to hide";

    const parentBtn = document.createElement("button");
    parentBtn.type = "button";
    parentBtn.className = "dc-tool-btn";
    parentBtn.textContent = "Parent ↑";
    parentBtn.disabled = true;

    const childBtn = document.createElement("button");
    childBtn.type = "button";
    childBtn.className = "dc-tool-btn";
    childBtn.textContent = "Child ↓";
    childBtn.disabled = true;

    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "dc-tool-btn";
    undoBtn.textContent = "Undo";
    undoBtn.disabled = true;

    const dockBtn = document.createElement("button");
    dockBtn.type = "button";
    dockBtn.className = "dc-tool-btn";
    dockBtn.title = "Move toolbar to bottom";
    dockBtn.textContent = "↓";

    const doneBtn = document.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "dc-tool-btn dc-done-btn";
    doneBtn.textContent = "Done";

    toolbar.append(dot, status, parentBtn, childBtn, undoBtn, dockBtn, doneBtn);

    const toast = document.createElement("div");
    toast.className = "dc-toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");

    const toastDot = document.createElement("span");
    toastDot.className = "dc-dot";

    const toastText = document.createElement("span");
    toastText.className = "dc-toast-text";

    const toastUndoBtn = document.createElement("button");
    toastUndoBtn.type = "button";
    toastUndoBtn.className = "dc-toast-undo";
    toastUndoBtn.textContent = "Undo";

    toast.append(toastDot, toastText, toastUndoBtn);

    layer.append(shield, animCanvas, peekBox, highlight, confirmPill, toolbar, toast);
    shadowRoot.append(style, layer);
    document.documentElement.appendChild(shadowHost);

    // Shield intercepts native browser clicks (e.g. Shift+Click opening <a> in a new tab)
    // and clicks aimed inside iframes, forwarding coordinates to our picker.
    const onShieldBlock = (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.type === "click") {
        onPickerClick(e);
      }
    };
    for (const type of [
      "pointerdown",
      "mousedown",
      "pointerup",
      "mouseup",
      "click",
      "auxclick",
      "dblclick",
      "contextmenu",
      "touchstart",
      "touchend",
    ]) {
      shield.addEventListener(type, onShieldBlock, true);
    }
    shield.addEventListener("mousemove", onMouseMove, true);

    // Toolbar & pill actions
    hideBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (lockedEl) {
        confirmHideElement(lockedEl);
      }
    });

    pillParentBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      selectParentElement();
    });

    pillChildBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      selectChildElement();
    });

    cancelPillBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      clearLockedSelection();
    });

    parentBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      selectParentElement();
    });

    childBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      selectChildElement();
    });

    undoBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      undoLastHide();
    });

    toastUndoBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      hideUndoToast();
      undoLastHide();
    });

    dockBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const isBottom = toolbar.classList.toggle("is-bottom");
      dockBtn.textContent = isBottom ? "↑" : "↓";
      dockBtn.title = isBottom ? "Move toolbar to top" : "Move toolbar to bottom";
    });

    doneBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      stopPicker();
    });

    ui = {
      shield,
      highlight,
      tagBadge,
      crumbParent,
      crumbSep,
      crumbTarget,
      crumbDim,
      peekBox,
      peekTag,
      confirmPill,
      pillParentBtn,
      pillChildBtn,
      hideBtn,
      toolbar,
      status,
      parentBtn,
      childBtn,
      undoBtn,
      dockBtn,
      doneBtn,
      toast,
      toastText,
      toastUndoBtn,
    };
  }

  function removeShadowUI() {
    if (shadowHost && activeParticles.length === 0 && !toastVisible && !peekSelector) {
      shadowHost.remove();
      shadowHost = null;
      shadowRoot = null;
      ui = null;
      animCanvas = null;
      animCtx = null;
    }
  }

  function clearPeekOverlay() {
    const hadPeek = Boolean(peekSelector);
    peekSelector = null;
    const peekStyle = document.getElementById(PEEK_STYLE_ID);
    if (peekStyle) peekStyle.remove();
    if (ui && ui.peekBox) {
      ui.peekBox.style.display = "none";
    }
    if (hadPeek) {
      applyManualHideStyle();
    }
    if (!pickerActive && activeParticles.length === 0) {
      removeShadowUI();
    }
  }

  function showPeekOverlay(selector) {
    if (!selector || pickerActive) return;
    clearPeekOverlay();

    let el = null;
    try {
      el = document.querySelector(selector);
    } catch {
      return;
    }
    if (!el || !el.isConnected) return;

    peekSelector = selector;
    applyManualHideStyle();

    const style = document.createElement("style");
    style.id = PEEK_STYLE_ID;
    style.textContent = `${selector} {\n  opacity: 0.45 !important;\n  pointer-events: none !important;\n}`;
    ensureStyleParent().appendChild(style);

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return;
    }

    ensureShadowUI();
    if (!ui || !ui.peekBox) return;

    ui.peekBox.style.display = "block";
    ui.peekBox.style.top = `${rect.top}px`;
    ui.peekBox.style.left = `${rect.left}px`;
    ui.peekBox.style.width = `${rect.width}px`;
    ui.peekBox.style.height = `${rect.height}px`;
    ui.peekTag.textContent = `Preview: ${getCompactTagString(el)}`;
    ui.peekTag.classList.toggle("is-inside", rect.top < 28);
  }

  function updateToolbarState() {
    if (!ui) return;
    ui.undoBtn.disabled = undoStack.length === 0;
    const canExpand = Boolean(lockedEl && lockedEl.parentElement && !isForbiddenTarget(lockedEl.parentElement));
    const canShrink = Boolean(lockedEl && selectionHistory.length > 0);
    ui.parentBtn.disabled = !canExpand;
    ui.pillParentBtn.disabled = !canExpand;
    ui.childBtn.disabled = !canShrink;
    ui.pillChildBtn.disabled = !canShrink;
    if (lockedEl) {
      ui.status.textContent = "Click Hide to confirm · ↑/↓ depth";
    } else {
      ui.status.textContent = "Click an item to hide · Shift+Click instant";
    }
  }

  function positionHighlight(el, isLocked) {
    if (!ui || !el || !el.isConnected) {
      if (ui) {
        ui.highlight.style.display = "none";
        ui.confirmPill.style.display = "none";
      }
      return;
    }

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      ui.highlight.style.display = "none";
      ui.confirmPill.style.display = "none";
      return;
    }

    ui.highlight.style.display = "block";
    ui.highlight.style.top = `${rect.top}px`;
    ui.highlight.style.left = `${rect.left}px`;
    ui.highlight.style.width = `${rect.width}px`;
    ui.highlight.style.height = `${rect.height}px`;
    ui.highlight.classList.toggle("is-locked", Boolean(isLocked));

    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    const parent = el.parentElement;
    if (parent && !isForbiddenTarget(parent)) {
      ui.crumbParent.textContent = getCompactTagString(parent);
      ui.crumbParent.style.display = "";
      ui.crumbSep.style.display = "";
    } else {
      ui.crumbParent.textContent = "";
      ui.crumbParent.style.display = "none";
      ui.crumbSep.style.display = "none";
    }
    ui.crumbTarget.textContent = getCompactTagString(el);
    ui.crumbDim.textContent = `${w}×${h}`;
    ui.tagBadge.classList.toggle("is-inside", rect.top < 32);

    if (isLocked) {
      const cx = Math.max(96, Math.min(window.innerWidth - 96, rect.left + rect.width / 2));
      const cy = Math.max(72, Math.min(window.innerHeight - 36, rect.top + rect.height / 2));
      ui.confirmPill.style.display = "inline-flex";
      ui.confirmPill.style.left = `${cx}px`;
      ui.confirmPill.style.top = `${cy}px`;
    } else {
      ui.confirmPill.style.display = "none";
    }
  }

  function clearLockedSelection() {
    lockedEl = null;
    selectionHistory.length = 0;
    if (hoveredEl && hoveredEl.isConnected) {
      positionHighlight(hoveredEl, false);
    } else if (ui) {
      ui.highlight.style.display = "none";
      ui.confirmPill.style.display = "none";
    }
    updateToolbarState();
  }

  function selectParentElement() {
    if (!lockedEl) return;
    const parent = lockedEl.parentElement;
    if (!parent || isForbiddenTarget(parent)) return;
    selectionHistory.push(lockedEl);
    lockedEl = parent;
    positionHighlight(lockedEl, true);
    updateToolbarState();
  }

  function selectChildElement() {
    if (!lockedEl || selectionHistory.length === 0) return;
    const prev = selectionHistory.pop();
    if (!prev || !prev.isConnected || isForbiddenTarget(prev)) {
      updateToolbarState();
      return;
    }
    lockedEl = prev;
    positionHighlight(lockedEl, true);
    updateToolbarState();
  }

  // ---------------------------------------------------------------------------
  // Dissolve particle animation (Safari-like vanish effect)
  // ---------------------------------------------------------------------------

  function triggerDissolveAnimation(rect) {
    if (prefersReducedMotion()) return;
    ensureShadowUI();
    if (!animCanvas) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = window.innerWidth;
    const height = window.innerHeight;
    if (animCanvas.width !== Math.round(width * dpr) || animCanvas.height !== Math.round(height * dpr)) {
      animCanvas.width = Math.round(width * dpr);
      animCanvas.height = Math.round(height * dpr);
      animCtx = animCanvas.getContext("2d");
      if (animCtx) animCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    } else if (!animCtx) {
      animCtx = animCanvas.getContext("2d");
      if (animCtx) animCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    if (!animCtx) return;

    const area = Math.max(1, rect.width * rect.height);
    const count = Math.max(55, Math.min(110, Math.round(Math.sqrt(area) * 0.25)));
    const now = performance.now();
    const palette = [
      "rgba(255, 255, 255, 0.9)",
      "rgba(215, 232, 255, 0.88)",
      "rgba(130, 188, 255, 0.85)",
      "rgba(10, 132, 255, 0.82)",
      "rgba(220, 224, 232, 0.86)",
    ];

    for (let i = 0; i < count; i += 1) {
      const x = rect.left + Math.random() * rect.width;
      const y = rect.top + Math.random() * rect.height;
      const angle = -Math.PI * 0.85 + Math.random() * Math.PI * 0.7;
      const speed = 45 + Math.random() * 140;
      activeParticles.push({
        x,
        y,
        vx: Math.cos(angle) * speed + (Math.random() - 0.5) * 30,
        vy: Math.sin(angle) * speed - Math.random() * 25,
        size: 3 + Math.random() * 6,
        rotation: Math.random() * Math.PI,
        vRot: (Math.random() - 0.5) * 5,
        color: palette[Math.floor(Math.random() * palette.length)],
        start: now + Math.random() * 60,
        duration: 360 + Math.random() * 140,
      });
    }

    if (animRafId === null) {
      animRafId = requestAnimationFrame(stepParticles);
    }
  }

  function stepParticles(now) {
    if (!animCtx || !animCanvas) {
      animRafId = null;
      activeParticles = [];
      return;
    }

    animCtx.clearRect(0, 0, window.innerWidth, window.innerHeight);

    const remaining = [];
    for (const p of activeParticles) {
      const elapsed = now - p.start;
      if (elapsed < 0) {
        remaining.push(p);
        continue;
      }
      const t = elapsed / p.duration;
      if (t >= 1) continue;

      const dt = elapsed / 1000;
      const easeOut = 1 - Math.pow(1 - t, 2);
      const px = p.x + p.vx * dt * (1 - t * 0.35);
      const py = p.y + p.vy * dt * (1 - t * 0.35);
      const alpha = 1 - easeOut;
      const size = p.size * (1 - t * 0.45);

      animCtx.save();
      animCtx.globalAlpha = alpha;
      animCtx.translate(px, py);
      animCtx.rotate(p.rotation + p.vRot * dt);
      animCtx.fillStyle = p.color;
      animCtx.beginPath();
      animCtx.roundRect(-size / 2, -size / 2, size, size, size * 0.25);
      animCtx.fill();
      animCtx.restore();

      remaining.push(p);
    }

    activeParticles = remaining;

    if (activeParticles.length > 0) {
      animRafId = requestAnimationFrame(stepParticles);
    } else {
      animCtx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      animRafId = null;
      if (!pickerActive) {
        removeShadowUI();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Hiding / Undo / Restore actions
  // ---------------------------------------------------------------------------

  function hideUndoToast() {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    toastVisible = false;
    if (ui && ui.toast) {
      ui.toast.classList.remove("is-visible");
    }
    if (!pickerActive && activeParticles.length === 0) {
      setTimeout(() => {
        if (!pickerActive && !toastVisible && activeParticles.length === 0) {
          removeShadowUI();
        }
      }, 200);
    }
  }

  function showUndoToast(label) {
    ensureShadowUI();
    if (!ui || !ui.toast) return;
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    toastVisible = true;
    ui.toastText.textContent = `Hidden ${label || "element"}`;
    requestAnimationFrame(() => {
      if (ui && ui.toast && toastVisible) {
        ui.toast.classList.add("is-visible");
      }
    });
    toastTimer = setTimeout(() => {
      hideUndoToast();
    }, 4500);
  }

  function normalizeElementNode(node) {
    if (!node) return null;
    if (node.nodeType === Node.ELEMENT_NODE) return node;
    return node.parentElement || null;
  }

  function findIframeByUrl(frameUrl) {
    if (!frameUrl) return null;
    const iframes = document.querySelectorAll("iframe");
    for (const iframe of iframes) {
      if (isForbiddenTarget(iframe)) continue;
      const rawSrc = iframe.getAttribute("src") || iframe.src || "";
      if (!rawSrc) continue;
      try {
        const resolved = new URL(rawSrc, location.href).href;
        if (resolved === frameUrl || rawSrc === frameUrl) {
          return iframe;
        }
      } catch {
        if (rawSrc === frameUrl) return iframe;
      }
    }
    return null;
  }

  function resolveContextMenuTarget(message) {
    const frameId = message && typeof message.frameId === "number" ? message.frameId : 0;
    if (frameId > 0) {
      const iframe = findIframeByUrl(message.frameUrl || "");
      if (iframe && iframe.isConnected && !isForbiddenTarget(iframe)) {
        return iframe;
      }
    }

    const guard = window.__dcPickerGuard;
    let candidate = null;
    let cx = lastContextX;
    let cy = lastContextY;

    if (lastContextTarget) {
      candidate = normalizeElementNode(lastContextTarget);
    } else if (guard && guard.lastContextTarget) {
      candidate = normalizeElementNode(guard.lastContextTarget);
      cx = guard.lastContextX || 0;
      cy = guard.lastContextY || 0;
    }

    if (candidate && candidate.isConnected && !isForbiddenTarget(candidate)) {
      return candidate;
    }

    if (cx > 0 || cy > 0) {
      const atPoint = normalizeElementNode(document.elementFromPoint(cx, cy));
      if (atPoint && atPoint.isConnected && !isForbiddenTarget(atPoint)) {
        return atPoint;
      }
    }

    const srcUrl = message && message.srcUrl ? message.srcUrl : "";
    if (srcUrl) {
      const mediaNodes = document.querySelectorAll("img[src], video[src], audio[src], iframe[src]");
      for (const el of mediaNodes) {
        if (isForbiddenTarget(el)) continue;
        try {
          if (new URL(el.getAttribute("src") || el.src, location.href).href === srcUrl) {
            return el;
          }
        } catch {
          // Ignore invalid URL.
        }
      }
    }

    const linkUrl = message && message.linkUrl ? message.linkUrl : "";
    if (linkUrl) {
      const links = document.querySelectorAll("a[href]");
      for (const el of links) {
        if (isForbiddenTarget(el)) continue;
        try {
          if (new URL(el.getAttribute("href") || el.href, location.href).href === linkUrl) {
            return el;
          }
        } catch {
          // Ignore invalid URL.
        }
      }
    }

    return null;
  }

  async function confirmHideElement(el, options = {}) {
    if (!el || isForbiddenTarget(el)) return null;

    const rect = el.getBoundingClientRect();
    const selector = generateSelector(el);
    if (!selector) return null;

    const label = getElementLabel(el);
    const createdAt = Date.now();

    lockedEl = null;
    hoveredEl = null;
    selectionHistory.length = 0;
    if (ui) {
      ui.highlight.style.display = "none";
      ui.confirmPill.style.display = "none";
    }

    triggerDissolveAnimation(rect);

    const existingIdx = manualRules.findIndex((r) => r.selector === selector);
    if (existingIdx === -1) {
      const rule = { selector, label, createdAt };
      manualRules.push(rule);
      undoStack.push(rule);
    } else {
      undoStack.push(manualRules[existingIdx]);
    }

    applyManualHideStyle();
    maybeUnlockScroll();
    updateToolbarState();
    notifyBadge();
    if (panelOpen) renderFloatingPanel();
    if (options.showToast && !pickerActive) {
      showUndoToast(label);
    }
    await saveManualRules();
    return { selector, label };
  }

  async function undoLastHide() {
    const rule = undoStack.pop();
    if (!rule) return;
    manualRules = manualRules.filter((r) => r.selector !== rule.selector);
    applyManualHideStyle();
    if (manualRules.length === 0 && countAutoHidden() === 0) {
      removeScrollUnlockStyle();
    }
    updateToolbarState();
    notifyBadge();
    if (panelOpen) renderFloatingPanel();
    await saveManualRules();
  }

  async function removeRuleBySelector(selector) {
    if (peekSelector === selector) {
      clearPeekOverlay();
    }
    manualRules = manualRules.filter((r) => r.selector !== selector);
    applyManualHideStyle();
    if (manualRules.length === 0 && countAutoHidden() === 0) {
      removeScrollUnlockStyle();
    }
    updateToolbarState();
    notifyBadge();
    await saveManualRules();
  }

  function restoreAutoHiddenElements() {
    const nodes = document.querySelectorAll('[data-dc-auto-hidden="1"]');
    for (const el of nodes) {
      const prevDisplay = el.getAttribute("data-dc-prev-display");
      if (prevDisplay) {
        el.style.setProperty("display", prevDisplay);
      } else {
        el.style.removeProperty("display");
      }
      el.removeAttribute("data-dc-auto-hidden");
      el.removeAttribute("data-dc-auto-category");
      el.removeAttribute("data-dc-prev-display");
    }
    if (manualRules.length === 0) {
      removeScrollUnlockStyle();
    }
    notifyBadge();
  }

  async function showAllHidden() {
    clearPeekOverlay();
    manualRules = [];
    undoStack.length = 0;
    autoHidePausedForSession = true;
    applyManualHideStyle();
    restoreAutoHiddenElements();
    removeScrollUnlockStyle();
    updateToolbarState();
    notifyBadge();
    await saveManualRules();
  }

  // ---------------------------------------------------------------------------
  // Picker Mode Event Handlers
  // ---------------------------------------------------------------------------

  function isFromShadowUI(event) {
    if (!shadowHost || !ui) return false;
    const path = event.composedPath ? event.composedPath() : [];
    // Only allow events targeting our interactive controls (toolbar / confirm pill),
    // NOT the full-screen shield, so page/window capture listeners remain blocked.
    return path.includes(ui.toolbar) || path.includes(ui.confirmPill);
  }

  function getElementAtPoint(clientX, clientY) {
    const prevDisplay = shadowHost ? shadowHost.style.display : "";
    if (shadowHost) shadowHost.style.display = "none";
    const el = document.elementFromPoint(clientX, clientY);
    if (shadowHost) shadowHost.style.display = prevDisplay;
    if (!el || isForbiddenTarget(el)) return null;
    return el;
  }

  function onMouseMove(e) {
    if (!pickerActive || lockedEl) return;
    if (isFromShadowUI(e)) return;
    const target = getElementAtPoint(e.clientX, e.clientY);
    if (target === hoveredEl) return;
    hoveredEl = target;
    if (hoveredEl) {
      positionHighlight(hoveredEl, false);
    } else if (ui) {
      ui.highlight.style.display = "none";
    }
  }

  function onPickerClick(e) {
    if (!pickerActive) return;
    if (isFromShadowUI(e)) return;

    const target = getElementAtPoint(e.clientX, e.clientY);
    if (!target) {
      clearLockedSelection();
      return;
    }

    if (e.shiftKey) {
      confirmHideElement(target);
      return;
    }

    selectionHistory.length = 0;
    lockedEl = target;
    hoveredEl = target;
    positionHighlight(lockedEl, true);
    updateToolbarState();
  }

  function onPointerIntercept(e) {
    if (!pickerActive) return;
    if (isFromShadowUI(e)) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    if (e.type !== "click") return;
    onPickerClick(e);
  }

  function onKeyDown(e) {
    if (!pickerActive) return;

    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (lockedEl) {
        clearLockedSelection();
      } else {
        stopPicker();
      }
      return;
    }

    if (e.key === "ArrowUp" && lockedEl) {
      e.preventDefault();
      e.stopPropagation();
      selectParentElement();
      return;
    }

    if (e.key === "ArrowDown" && lockedEl) {
      e.preventDefault();
      e.stopPropagation();
      selectChildElement();
      return;
    }

    if (e.key === "Enter" && lockedEl) {
      e.preventDefault();
      e.stopPropagation();
      confirmHideElement(lockedEl);
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
      if (undoStack.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        undoLastHide();
      }
    }
  }

  function onScrollOrResize() {
    if (!pickerActive) return;
    const target = lockedEl || hoveredEl;
    if (target && target.isConnected) {
      positionHighlight(target, Boolean(lockedEl));
    }
  }

  function wirePickerGuard() {
    const guard = window.__dcPickerGuard;
    if (!guard) return false;
    guard.active = pickerActive;
    guard.isFromOwnUI = isFromShadowUI;
    guard.onMouseMove = onMouseMove;
    guard.onClick = onPickerClick;
    guard.onKeyDown = onKeyDown;
    return true;
  }

  function startPicker() {
    if (pickerActive) return;
    hideUndoToast();
    clearPeekOverlay();
    pickerActive = true;
    hoveredEl = null;
    lockedEl = null;
    selectionHistory.length = 0;

    ensureShadowUI();
    ui.shield.classList.add("is-active");
    ui.toolbar.classList.add("is-visible");
    updateToolbarState();
    syncDocumentGuardAttrs();

    // Use the early document_start guard when installed so we beat page capture listeners.
    if (!wirePickerGuard()) {
      window.addEventListener("mousemove", onMouseMove, true);
      window.addEventListener("pointerdown", onPointerIntercept, true);
      window.addEventListener("mousedown", onPointerIntercept, true);
      window.addEventListener("pointerup", onPointerIntercept, true);
      window.addEventListener("mouseup", onPointerIntercept, true);
      window.addEventListener("click", onPointerIntercept, true);
      window.addEventListener("auxclick", onPointerIntercept, true);
      window.addEventListener("keydown", onKeyDown, true);
    }
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize, true);
  }

  function stopPicker() {
    if (!pickerActive) return;
    pickerActive = false;
    hoveredEl = null;
    lockedEl = null;
    selectionHistory.length = 0;
    syncDocumentGuardAttrs();

    if (window.__dcPickerGuard) {
      window.__dcPickerGuard.active = false;
    }

    window.removeEventListener("mousemove", onMouseMove, true);
    window.removeEventListener("pointerdown", onPointerIntercept, true);
    window.removeEventListener("mousedown", onPointerIntercept, true);
    window.removeEventListener("pointerup", onPointerIntercept, true);
    window.removeEventListener("mouseup", onPointerIntercept, true);
    window.removeEventListener("click", onPointerIntercept, true);
    window.removeEventListener("auxclick", onPointerIntercept, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("scroll", onScrollOrResize, true);
    window.removeEventListener("resize", onScrollOrResize, true);

    if (ui) {
      ui.shield.classList.remove("is-active");
      ui.toolbar.classList.remove("is-visible");
      ui.highlight.style.display = "none";
      ui.confirmPill.style.display = "none";
    }
    removeShadowUI();
  }

  // ---------------------------------------------------------------------------
  // Automatic Distraction Hiding Engine
  // ---------------------------------------------------------------------------

  const COOKIE_SELECTORS = [
    "#onetrust-banner-sdk",
    "#onetrust-consent-sdk",
    "#CybotCookiebotDialog",
    "#CybotCookiebotDialogBodyUnderlay",
    "#truste-consent-track",
    ".qc-cmp2-container",
    "#didomi-host",
    ".osano-cm-window",
    ".klaro",
    "#cookie-law-info-bar",
    ".cc-window",
    "#usercentrics-root",
    "#gdpr-new-container",
    "#gdpr-banner",
    ".gdpr-banner",
    ".gdpr-consent",
    ".gdpr-modal",
    "#cookieBanner",
    "#cookieConsent",
    "#cookieNotice",
    "#cookiePolicy",
    "#consent-banner",
    "#privacy-banner",
    '[id*="cookie-banner" i]',
    '[class*="cookie-banner" i]',
    '[id*="cookie_banner" i]',
    '[class*="cookie_banner" i]',
    '[id*="cookie-consent" i]',
    '[class*="cookie-consent" i]',
    '[id*="cookie_consent" i]',
    '[class*="cookie_consent" i]',
    '[id*="cookie-notice" i]',
    '[class*="cookie-notice" i]',
    '[id*="cookie-bar" i]',
    '[class*="cookie-bar" i]',
    '[id*="cookie-pref" i]',
    '[class*="cookie-pref" i]',
    '[id*="consent-banner" i]',
    '[class*="consent-banner" i]',
    '[id*="privacy-banner" i]',
    '[class*="privacy-banner" i]',
    '[aria-label*="cookie" i][role="dialog"]',
    '[aria-label*="privacy" i][role="dialog"]',
    '[aria-label*="consent" i][role="dialog"]',
  ];

  const COOKIE_ATTR_RE =
    /\b(gdpr|cookie[-_]?(banner|consent|notice|bar|pref|preferences|policy|modal|popup|dialog)|consent[-_]?(banner|modal|popup|bar|dialog)|privacy[-_]?(banner|notice|consent|modal|dialog))\b/i;

  const COOKIE_TEXT_TOPIC_RE = /\b(cookies?|gdpr)\b/i;
  const COOKIE_TEXT_ACTION_RE =
    /\b(cookie preferences|accept all|accept cookies|reject all|manage cookies|cookie settings|we use cookies|uses cookies|similar technologies|consent to)\b/i;

  const REJECT_BTN_RE =
    /^(reject all|decline all|deny all|refuse all|necessary only|essential only|only necessary|only essential|continue without accepting|save & exit|reject non-essential|reject optional|decline|reject)$/i;
  const REJECT_BTN_CONTAINS_RE =
    /\b(reject all|decline all|deny all|refuse all|necessary only|essential only|only necessary|only essential|continue without accepting|reject optional|reject non-essential)\b/i;

  const PROMO_SELECTORS = [
    ".smartbanner",
    ".smart-app-banner",
    "#smartbanner",
    '[id*="app-banner" i]',
    '[class*="app-banner" i]',
    '[id*="smart-banner" i]',
    '[class*="smart-banner" i]',
    '[id*="smartbanner" i]',
    '[class*="smartbanner" i]',
    '[id*="download-app" i]',
    '[class*="download-app" i]',
    '[id*="open-in-app" i]',
    '[class*="open-in-app" i]',
    '[data-testid*="app-banner" i]',
    '[data-testid*="promo-banner" i]',
  ];

  const PROMO_ATTR_RE =
    /\b(app[-_]?banner|smart[-_]?banner|open[-_]?in[-_]?app|download[-_]?app|get[-_]?the[-_]?app|mobile[-_]?app[-_]?promo|install[-_]?app[-_]?banner)\b/i;
  const PROMO_TEXT_RE =
    /\b(open in (the )?app|get the app|download (the |our )?app|continue in (the )?app|better in the app|install our app)\b/i;

  function tryClickRejectButton(container) {
    if (!container || !settings.preferRejectCookies) return false;
    if (container.getAttribute("data-dc-reject-tried") === "1") return false;
    container.setAttribute("data-dc-reject-tried", "1");

    const buttons = container.querySelectorAll('button, [role="button"], a');
    for (const btn of buttons) {
      if (!isElementVisible(btn)) continue;
      const text = (btn.innerText || btn.textContent || btn.getAttribute("aria-label") || "")
        .trim()
        .replace(/\s+/g, " ");
      if (!text || text.length > 48) continue;
      if (/\b(accept|allow all|agree)\b/i.test(text)) continue;
      if (REJECT_BTN_RE.test(text) || REJECT_BTN_CONTAINS_RE.test(text)) {
        try {
          btn.click();
          return true;
        } catch {
          return false;
        }
      }
    }
    return false;
  }

  function handleCookieBanner(el) {
    if (!isElementVisible(el)) return false;
    if (!isSafeToAutoHide(el)) return false;
    if (settings.preferRejectCookies && el.getAttribute("data-dc-reject-tried") !== "1") {
      if (tryClickRejectButton(el)) {
        // Give the site's CMP handler a moment to close cleanly; hide as fallback if still visible.
        setTimeout(() => {
          if (isAutoHideActiveOnSite() && isElementVisible(el)) {
            if (hideElementAuto(el, "cookies")) {
              maybeUnlockScroll();
              notifyBadge();
            }
          }
        }, 450);
        return false;
      }
    }
    return hideElementAuto(el, "cookies");
  }

  const WIDGET_SELECTORS = [
    "#intercom-container",
    ".intercom-lightweight-app",
    "#drift-widget",
    "#drift-frame-controller",
    "#hubspot-messages-iframe-container",
    ".crisp-client",
    "#launcher",
    "#tidio-chat",
    "#fc_frame",
    ".zEWidget-launcher",
    '[id*="chat-widget" i]',
    '[class*="chat-widget" i]',
  ];

  const MODAL_KEYWORD_RE =
    /\b(popup|pop-up|modal|overlay|newsletter|subscribe|interstitial|paywall|backdrop|lightbox|promo-modal|signup-modal|sign-up-modal|email-capture|gate-overlay)\b/i;

  const BACKDROP_KEYWORD_RE = /\b(backdrop|overlay|modal-bg|modal-mask|dialog-backdrop|lightbox-bg)\b/i;

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.getAttribute("data-dc-auto-hidden") === "1") return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 12 && rect.height > 12;
  }

  function isSafeToAutoHide(el) {
    if (isForbiddenTarget(el)) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "main" || tag === "article" || tag === "header" || tag === "nav") {
      return false;
    }
    if (el.querySelector("main, article")) {
      return false;
    }
    return true;
  }

  function isTopNavbar(el, rect) {
    return rect.height < 110 && rect.top <= 5 && rect.width > window.innerWidth * 0.8;
  }

  function hideElementAuto(el, category) {
    if (!el || el.getAttribute("data-dc-auto-hidden") === "1") return false;
    if (!isSafeToAutoHide(el)) return false;
    const prevDisplay = el.style.getPropertyValue("display");
    el.setAttribute("data-dc-auto-hidden", "1");
    el.setAttribute("data-dc-auto-category", category);
    if (prevDisplay) {
      el.setAttribute("data-dc-prev-display", prevDisplay);
    }
    el.style.setProperty("display", "none", "important");
    return true;
  }

  function isSemiTransparentDarkBg(bg) {
    if (!bg || bg === "transparent") return false;
    const match = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
    if (!match) return false;
    const r = Number(match[1]);
    const g = Number(match[2]);
    const b = Number(match[3]);
    const a = match[4] !== undefined ? Number(match[4]) : 1;
    const luminance = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
    return luminance < 0.35 && a >= 0.2 && a <= 0.96;
  }

  function isAutoHideActiveOnSite() {
    if (autoHidePausedForSession) return false;
    if (!settings.autoHideEnabled) return false;
    if (settings.disabledAutoHideSites && settings.disabledAutoHideSites[HOSTNAME]) return false;
    return true;
  }

  function runAutoHide() {
    if (!isAutoHideActiveOnSite() || !document.body) return;

    let hidAny = false;
    let hidModal = false;

    // 1. Cookie banners (known selectors + smart fixed/sticky heuristic)
    if (settings.categories.cookies) {
      for (const selector of COOKIE_SELECTORS) {
        let matches = [];
        try {
          matches = document.querySelectorAll(selector);
        } catch {
          continue;
        }
        for (const el of matches) {
          if (handleCookieBanner(el)) {
            hidAny = true;
          }
        }
      }

      const cookieCandidates = document.querySelectorAll("div, section, aside, dialog, footer");
      for (const el of cookieCandidates) {
        if (!isElementVisible(el)) continue;
        if (!isSafeToAutoHide(el)) continue;
        const style = getComputedStyle(el);
        const pos = style.position;
        if (pos !== "fixed" && pos !== "sticky") continue;

        const rect = el.getBoundingClientRect();
        if (rect.height < 32 || rect.height > window.innerHeight * 0.7) continue;

        const attrHaystack = [
          el.id || "",
          typeof el.className === "string" ? el.className : "",
          el.getAttribute("aria-label") || "",
        ].join(" ");

        const isAttrMatch = COOKIE_ATTR_RE.test(attrHaystack);
        let isTextMatch = false;
        if (!isAttrMatch) {
          const zIndex = parseInt(style.zIndex, 10);
          if (!Number.isNaN(zIndex) && zIndex >= 10) {
            const text = (el.innerText || "").trim();
            if (text.length >= 25 && text.length <= 1800) {
              isTextMatch = COOKIE_TEXT_TOPIC_RE.test(text) && COOKIE_TEXT_ACTION_RE.test(text);
            }
          }
        }

        if (isAttrMatch || isTextMatch) {
          if (handleCookieBanner(el)) {
            hidAny = true;
          }
        }
      }
    }

    // 1b. Floating promo strips & "Open in App" banners
    if (settings.categories.promos) {
      for (const selector of PROMO_SELECTORS) {
        let matches = [];
        try {
          matches = document.querySelectorAll(selector);
        } catch {
          continue;
        }
        for (const el of matches) {
          if (!isElementVisible(el)) continue;
          const style = getComputedStyle(el);
          if (style.position !== "fixed" && style.position !== "sticky") continue;
          if (hideElementAuto(el, "promos")) {
            hidAny = true;
          }
        }
      }

      const promoCandidates = document.querySelectorAll("div, section, aside, footer");
      for (const el of promoCandidates) {
        if (!isElementVisible(el)) continue;
        if (!isSafeToAutoHide(el)) continue;
        const style = getComputedStyle(el);
        if (style.position !== "fixed" && style.position !== "sticky") continue;
        const rect = el.getBoundingClientRect();
        if (rect.height < 28 || rect.height > 200) continue;
        if (isTopNavbar(el, rect)) continue;

        const attrHaystack = [
          el.id || "",
          typeof el.className === "string" ? el.className : "",
          el.getAttribute("aria-label") || "",
        ].join(" ");
        const attrHit = PROMO_ATTR_RE.test(attrHaystack);
        let textHit = false;
        if (!attrHit) {
          const text = (el.innerText || "").trim();
          if (text.length >= 8 && text.length <= 260) {
            textHit = PROMO_TEXT_RE.test(text);
          }
        }
        if (attrHit || textHit) {
          if (hideElementAuto(el, "promos")) {
            hidAny = true;
          }
        }
      }
    }

    // 2. Chat widgets & floating launchers
    if (settings.categories.widgets) {
      for (const selector of WIDGET_SELECTORS) {
        let matches = [];
        try {
          matches = document.querySelectorAll(selector);
        } catch {
          continue;
        }
        for (const el of matches) {
          if (!isElementVisible(el)) continue;
          // Guard generic #launcher so we don't accidentally hide non-Zendesk elements
          if (selector === "#launcher" && el.tagName.toLowerCase() !== "iframe") continue;
          if (hideElementAuto(el, "widgets")) {
            hidAny = true;
          }
        }
      }
    }

    // 3. Modals, newsletter/promo popups & backdrops
    if (settings.categories.modals) {
      // 3a. Popups mounted directly under <html> (outside <body>), common for ad/fake-dialog scripts
      for (const el of document.documentElement.children) {
        if (el === document.head || el === document.body) continue;
        if (shadowHost && el === shadowHost) continue;
        if (!isElementVisible(el)) continue;
        const style = getComputedStyle(el);
        const zIndex = parseInt(style.zIndex, 10);
        if (style.position === "fixed" && !Number.isNaN(zIndex) && zIndex >= 100000) {
          if (hideElementAuto(el, "modals")) {
            hidAny = true;
            hidModal = true;
          }
        }
      }

      // 3b. Bare floating ad iframes (e.g. fake antivirus/adblock cards with allow-popups)
      const adIframes = document.querySelectorAll('iframe[sandbox*="allow-popups"]');
      for (const el of adIframes) {
        if (!isElementVisible(el)) continue;
        const style = getComputedStyle(el);
        const zIndex = parseInt(style.zIndex, 10);
        if (style.position === "fixed" && !Number.isNaN(zIndex) && zIndex >= 1000000) {
          if (hideElementAuto(el, "modals")) {
            hidAny = true;
            hidModal = true;
          }
        }
      }

      // 3c. Transparent max-z-index click-hijack overlays (placed over play/pause, fullscreen, etc.)
      const fixedDivs = document.querySelectorAll("div");
      for (const el of fixedDivs) {
        if (el.getAttribute("data-dc-auto-hidden") === "1") continue;
        if (shadowHost && (el === shadowHost || shadowHost.contains(el))) continue;
        if (panelHost && (el === panelHost || panelHost.contains(el))) continue;
        const style = getComputedStyle(el);
        if (style.position !== "fixed") continue;
        const zIndex = parseInt(style.zIndex, 10);
        if (Number.isNaN(zIndex) || zIndex < 2000000000) continue;
        if (style.cursor !== "pointer") continue;
        const bg = style.backgroundColor || "";
        const isTransparentBg = bg === "transparent" || /^rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0(?:\.0+)?\s*\)$/.test(bg);
        if (!isTransparentBg) continue;
        if ((el.textContent || "").trim().length > 0) continue;
        if (el.querySelector("video, img, svg, canvas, input, button, iframe, select, textarea")) continue;
        if (hideElementAuto(el, "modals")) {
          hidAny = true;
        }
      }

      const candidates = document.querySelectorAll("div, section, aside, dialog");
      const backdropCandidates = [];

      for (const el of candidates) {
        if (!isElementVisible(el)) continue;
        const style = getComputedStyle(el);
        const pos = style.position;
        if (pos !== "fixed" && pos !== "sticky") continue;

        const zIndex = parseInt(style.zIndex, 10);
        if (Number.isNaN(zIndex) || zIndex < 40) continue;

        const rect = el.getBoundingClientRect();
        const role = (el.getAttribute("role") || "").toLowerCase();
        if (role === "alert" && rect.width < 420 && rect.height < 140) continue;

        const haystack = [
          el.id || "",
          typeof el.className === "string" ? el.className : "",
          role,
          el.getAttribute("aria-modal") === "true" ? "modal" : "",
          el.getAttribute("aria-label") || "",
        ].join(" ");

        // Check for full-screen darkened backdrops
        const coversViewport =
          pos === "fixed" &&
          rect.width >= window.innerWidth * 0.85 &&
          rect.height >= window.innerHeight * 0.85;

        if (coversViewport && isSemiTransparentDarkBg(style.backgroundColor)) {
          const textLen = (el.textContent || "").trim().length;
          if (textLen < 40 || BACKDROP_KEYWORD_RE.test(haystack)) {
            backdropCandidates.push(el);
            continue;
          }
        }

        if (zIndex < 50) continue;

        const isCookieMatch = /cookie|consent|gdpr/i.test(haystack);
        if (isTopNavbar(el, rect) && !isCookieMatch && !/promo|banner/i.test(haystack)) {
          continue;
        }

        const hasPopupIframe =
          pos === "fixed" &&
          zIndex >= 1000000 &&
          Boolean(el.querySelector('iframe[srcdoc], iframe[sandbox*="allow-popups"]'));

        if (MODAL_KEYWORD_RE.test(haystack) || el.getAttribute("aria-modal") === "true" || hasPopupIframe) {
          if (hideElementAuto(el, "modals")) {
            hidAny = true;
            hidModal = true;
          }
        }
      }

      if (hidModal || backdropCandidates.length > 0) {
        for (const el of backdropCandidates) {
          if (!isElementVisible(el)) continue;
          const haystack = `${el.id || ""} ${typeof el.className === "string" ? el.className : ""}`;
          if (hidModal || BACKDROP_KEYWORD_RE.test(haystack)) {
            if (hideElementAuto(el, "modals")) {
              hidAny = true;
            }
          }
        }
      }
    }

    if (hidAny) {
      maybeUnlockScroll();
      notifyBadge();
    }
  }

  function scheduleAutoHide() {
    if (!isAutoHideActiveOnSite()) return;
    if (autoHideTimer) clearTimeout(autoHideTimer);
    autoHideTimer = setTimeout(() => {
      autoHideTimer = null;
      runAutoHide();
    }, 250);
  }

  function ensureMutationObserver() {
    if (mutationObserver || !document.documentElement) return;
    mutationObserver = new MutationObserver(() => {
      if (!isAutoHideActiveOnSite()) return;
      scheduleAutoHide();
    });
    // Observe documentElement (not just body) so popups appended after <body> are caught.
    mutationObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
  }

  // ---------------------------------------------------------------------------
  // Message & storage change listeners
  // ---------------------------------------------------------------------------

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === "PING") {
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "GET_STATE") {
      sendResponse({
        hostname: HOSTNAME,
        pickerActive,
        manualRules,
        manualMatchedCount: countManualMatched(),
        autoHiddenCount: countAutoHidden(),
        autoHiddenBreakdown: getAutoHiddenBreakdown(),
        blockedRedirectsCount,
        autoHidePausedForSession,
        settings,
      });
      return false;
    }

    if (message.type === "TOGGLE_PICKER") {
      if (pickerActive) stopPicker();
      else startPicker();
      if (panelOpen) closeFloatingPanel();
      sendResponse({ pickerActive });
      return false;
    }

    if (message.type === "TOGGLE_PANEL") {
      toggleFloatingPanel();
      sendResponse({ panelOpen });
      return false;
    }

    if (message.type === "START_PICKER") {
      startPicker();
      sendResponse({ pickerActive });
      return false;
    }

    if (message.type === "STOP_PICKER") {
      stopPicker();
      sendResponse({ pickerActive });
      return false;
    }

    if (message.type === "REMOVE_RULE") {
      removeRuleBySelector(message.selector)
        .then(() => sendResponse({ ok: true, manualRules }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    if (message.type === "RESTORE_AUTO_HIDDEN") {
      autoHidePausedForSession = true;
      restoreAutoHiddenElements();
      sendResponse({ ok: true, autoHiddenCount: 0 });
      return false;
    }

    if (message.type === "SHOW_ALL_HIDDEN") {
      showAllHidden()
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    if (message.type === "FRAME_REDIRECT_BLOCKED") {
      blockedRedirectsCount += 1;
      notifyBadge();
      if (panelOpen) renderFloatingPanel();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "HIDE_CONTEXT_TARGET") {
      const target = resolveContextMenuTarget(message);
      lastContextTarget = null;
      if (window.__dcPickerGuard) {
        window.__dcPickerGuard.lastContextTarget = null;
      }
      if (!target) {
        sendResponse({ ok: false, reason: "no-target" });
        return false;
      }
      confirmHideElement(target, { showToast: !pickerActive })
        .then((result) => {
          if (result) {
            sendResponse({ ok: true, selector: result.selector, label: result.label });
          } else {
            sendResponse({ ok: false, reason: "unhideable" });
          }
        })
        .catch(() => sendResponse({ ok: false, reason: "error" }));
      return true;
    }

    if (message.type === "PEEK_RULE") {
      showPeekOverlay(message.selector || "");
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "CLEAR_PEEK") {
      clearPeekOverlay();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  window.addEventListener(
    "contextmenu",
    (e) => {
      if (pickerActive) return;
      const path = e.composedPath ? e.composedPath() : [];
      const rawTarget = path.length > 0 ? path[0] : e.target;
      lastContextTarget = rawTarget || null;
      lastContextX = typeof e.clientX === "number" ? e.clientX : 0;
      lastContextY = typeof e.clientY === "number" ? e.clientY : 0;
    },
    { capture: true, passive: true }
  );

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;

    if (changes.siteRules) {
      const allRules = changes.siteRules.newValue || {};
      manualRules = Array.isArray(allRules[HOSTNAME]) ? allRules[HOSTNAME].slice() : [];
      applyManualHideStyle();
      notifyBadge();
    }

    if (changes.settings) {
      const prevActive = isAutoHideActiveOnSite();
      settings = normalizeSettings(changes.settings.newValue);
      autoHidePausedForSession = false;
      const nowActive = isAutoHideActiveOnSite();
      syncDocumentGuardAttrs();

      if (nowActive) {
        restoreAutoHiddenElements();
        runAutoHide();
        ensureMutationObserver();
      } else if (prevActive && !nowActive) {
        restoreAutoHiddenElements();
      }
      notifyBadge();
    }
  });

  window.addEventListener("dc-redirect-blocked", () => {
    blockedRedirectsCount += 1;
    notifyBadge();
    if (panelOpen) renderFloatingPanel();
  });

  // ---------------------------------------------------------------------------
  // In-page Rounded Frosted-Glass Floating Panel (Shadow DOM)
  // ---------------------------------------------------------------------------

  const PANEL_HOST_ID = "dc-panel-root";
  let panelHost = null;
  let panelShadow = null;
  let panelOpen = false;
  let panelEls = null;

  function saveSettingsFromPanel() {
    syncDocumentGuardAttrs();
    chrome.storage.local.set({ settings }).catch(() => {});
  }

  function buildFloatingPanel() {
    if (panelHost && panelHost.isConnected) {
      if (document.documentElement.lastElementChild !== panelHost) {
        document.documentElement.appendChild(panelHost);
      }
      return;
    }

    panelHost = document.createElement("div");
    panelHost.id = PANEL_HOST_ID;
    panelHost.style.cssText =
      "all: initial; position: fixed; inset: 0; width: 0; height: 0; z-index: 2147483647; pointer-events: none;";
    panelShadow = panelHost.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        all: initial;
        font-family: "Inter", "Segoe UI Variable Text", "Segoe UI Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        color-scheme: light dark;
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
      }

      * {
        box-sizing: border-box;
        font-family: "Inter", "Segoe UI Variable Text", "Segoe UI Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      }

      [hidden] {
        display: none !important;
      }

      .backdrop {
        position: fixed;
        inset: 0;
        background: transparent;
        pointer-events: auto;
        z-index: 2147483646;
      }

      .panel {
        --bg: rgba(244, 246, 250, 0.88);
        --surface: rgba(255, 255, 255, 0.82);
        --surface-muted: rgba(15, 23, 42, 0.048);
        --surface-hover: rgba(15, 23, 42, 0.08);
        --text: #14171f;
        --text-secondary: #646a78;
        --border: rgba(15, 23, 42, 0.09);
        --panel-border: rgba(255, 255, 255, 0.72);
        --specular: inset 0 1px 0 rgba(255, 255, 255, 0.85);
        --accent: #0a84ff;
        --accent-hover: #0070e0;
        --accent-soft: rgba(10, 132, 255, 0.14);
        --success: #28b44c;
        --success-soft: rgba(40, 180, 76, 0.15);
        --warning: #d97706;
        --warning-soft: rgba(245, 158, 11, 0.16);
        --danger: #ff3b30;
        --danger-soft: rgba(255, 59, 48, 0.13);
        --violet: #7c3aed;
        --violet-soft: rgba(124, 58, 237, 0.14);
        --cat-cookies: #d97706;
        --cat-cookies-soft: rgba(245, 158, 11, 0.16);
        --cat-modals: #6366f1;
        --cat-modals-soft: rgba(99, 102, 241, 0.15);
        --cat-promos: #e11d48;
        --cat-promos-soft: rgba(244, 63, 94, 0.14);
        --cat-widgets: #059669;
        --cat-widgets-soft: rgba(16, 185, 129, 0.15);
        --cat-redirects: #7c3aed;
        --cat-redirects-soft: rgba(139, 92, 246, 0.15);
        --switch-off: rgba(120, 120, 128, 0.3);
        --scrollbar-thumb: rgba(15, 23, 42, 0.22);

        position: fixed;
        top: 14px;
        right: 16px;
        width: 340px;
        max-height: calc(100vh - 28px);
        overflow-y: auto;
        padding: 13px;
        display: flex;
        flex-direction: column;
        gap: 10px;
        border-radius: 20px;
        background: var(--bg);
        backdrop-filter: blur(26px) saturate(180%);
        -webkit-backdrop-filter: blur(26px) saturate(180%);
        border: 1px solid var(--panel-border);
        box-shadow:
          0 24px 60px rgba(15, 23, 42, 0.22),
          0 4px 16px rgba(15, 23, 42, 0.1),
          0 0 0 0.5px rgba(15, 23, 42, 0.12),
          var(--specular);
        color: var(--text);
        font-family: "Inter", "Segoe UI Variable Text", "Segoe UI Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        font-size: 12.5px;
        line-height: 1.42;
        letter-spacing: -0.006em;
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
        pointer-events: auto;
        z-index: 2147483647;
        transform-origin: top right;
        opacity: 0;
        transform: translateY(-8px) scale(0.96);
        transition: opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
      }

      .panel.is-open {
        opacity: 1;
        transform: translateY(0) scale(1);
      }

      @media (prefers-color-scheme: dark) {
        .panel {
          --bg: rgba(24, 25, 30, 0.86);
          --surface: rgba(40, 42, 50, 0.76);
          --surface-muted: rgba(255, 255, 255, 0.065);
          --surface-hover: rgba(255, 255, 255, 0.105);
          --text: #f5f7fa;
          --text-secondary: #9ea4b3;
          --border: rgba(255, 255, 255, 0.1);
          --panel-border: rgba(255, 255, 255, 0.14);
          --specular: inset 0 1px 0 rgba(255, 255, 255, 0.14);
          --accent: #0a84ff;
          --accent-hover: #2d96ff;
          --accent-soft: rgba(10, 132, 255, 0.24);
          --success: #32d74b;
          --success-soft: rgba(50, 215, 75, 0.18);
          --warning: #fbbf24;
          --warning-soft: rgba(251, 191, 36, 0.16);
          --danger: #ff453a;
          --danger-soft: rgba(255, 69, 58, 0.2);
          --violet: #a78bfa;
          --violet-soft: rgba(167, 139, 250, 0.18);
          --cat-cookies: #fbbf24;
          --cat-cookies-soft: rgba(251, 191, 36, 0.17);
          --cat-modals: #818cf8;
          --cat-modals-soft: rgba(129, 140, 248, 0.18);
          --cat-promos: #fb7185;
          --cat-promos-soft: rgba(251, 113, 133, 0.18);
          --cat-widgets: #34d399;
          --cat-widgets-soft: rgba(52, 211, 153, 0.17);
          --cat-redirects: #a78bfa;
          --cat-redirects-soft: rgba(167, 139, 250, 0.18);
          --switch-off: rgba(142, 142, 152, 0.4);
          --scrollbar-thumb: rgba(255, 255, 255, 0.22);
          box-shadow:
            0 28px 68px rgba(0, 0, 0, 0.56),
            0 6px 20px rgba(0, 0, 0, 0.36),
            0 0 0 0.5px rgba(255, 255, 255, 0.08),
            var(--specular);
        }
      }

      .panel::-webkit-scrollbar,
      .hidden-list::-webkit-scrollbar {
        width: 5px;
      }

      .panel::-webkit-scrollbar-track,
      .hidden-list::-webkit-scrollbar-track {
        background: transparent;
      }

      .panel::-webkit-scrollbar-thumb,
      .hidden-list::-webkit-scrollbar-thumb {
        background: var(--scrollbar-thumb);
        border-radius: 999px;
      }

      button:focus-visible,
      input:focus-visible,
      summary:focus-visible,
      .switch input:focus-visible + .slider,
      .check-row:has(input:focus-visible) {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
      }

      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }

      .brand {
        display: flex;
        align-items: center;
        gap: 9px;
        min-width: 0;
      }

      .brand-icon {
        width: 30px;
        height: 30px;
        border-radius: 8px;
        flex-shrink: 0;
        box-shadow: 0 3px 10px rgba(10, 132, 255, 0.34);
      }

      .brand-text {
        min-width: 0;
      }

      .title {
        margin: 0;
        font-size: 13.5px;
        font-weight: 650;
        letter-spacing: -0.02em;
        line-height: 1.2;
        color: var(--text);
      }

      .host-row {
        display: flex;
        align-items: center;
        gap: 5px;
        margin-top: 2px;
        min-width: 0;
      }

      .site-badge {
        width: 14px;
        height: 14px;
        border-radius: 4px;
        background: var(--accent-soft);
        color: var(--accent);
        font-size: 9px;
        font-weight: 700;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        overflow: hidden;
      }

      .site-badge img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
      }

      .hostname {
        display: block;
        max-width: 145px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 11px;
        font-weight: 400;
        letter-spacing: -0.005em;
        color: var(--text-secondary);
      }

      .header-right {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }

      .status-pill {
        appearance: none;
        border: 1px solid var(--border);
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 4px 9px;
        border-radius: 999px;
        font-family: inherit;
        font-size: 10.5px;
        font-weight: 600;
        background: var(--surface-muted);
        color: var(--text-secondary);
        cursor: pointer;
        transition: background 180ms ease, color 180ms ease, border-color 180ms ease, transform 80ms ease;
      }

      .status-pill:hover {
        filter: brightness(0.96);
      }

      .status-pill:active {
        transform: scale(0.96);
      }

      .status-dot {
        position: relative;
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: currentColor;
        flex-shrink: 0;
      }

      .status-pill.is-active {
        background: var(--success-soft);
        color: var(--success);
        border-color: rgba(40, 180, 76, 0.28);
      }

      .status-pill.is-active .status-dot {
        box-shadow: 0 0 6px var(--success);
        animation: dc-dot-breathe 2.2s ease-in-out infinite;
      }

      .status-pill.is-active .status-dot::after {
        content: "";
        position: absolute;
        inset: -1px;
        border-radius: 50%;
        background: var(--success);
        animation: dc-blip 2.2s cubic-bezier(0.22, 1, 0.36, 1) infinite;
      }

      @keyframes dc-blip {
        0% {
          transform: scale(1);
          opacity: 0.72;
        }
        70% {
          transform: scale(2.8);
          opacity: 0;
        }
        100% {
          transform: scale(2.8);
          opacity: 0;
        }
      }

      @keyframes dc-dot-breathe {
        0%, 100% {
          transform: scale(1);
          opacity: 1;
        }
        50% {
          transform: scale(1.14);
          opacity: 0.88;
        }
      }

      .status-pill.is-paused {
        background: var(--warning-soft);
        color: var(--warning);
        border-color: rgba(245, 158, 11, 0.3);
      }

      .close-btn {
        appearance: none;
        border: none;
        background: var(--surface-muted);
        color: var(--text-secondary);
        width: 24px;
        height: 24px;
        border-radius: 999px;
        font-family: inherit;
        font-size: 14px;
        line-height: 1;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition: background 120ms ease, color 120ms ease;
      }

      .close-btn:hover {
        background: var(--border);
        color: var(--text);
      }

      .metrics-strip {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 7px;
      }

      .metric-card {
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 12px;
        padding: 7px 6px;
        text-align: center;
        box-shadow: var(--specular);
      }

      .metric-value {
        font-size: 16px;
        font-weight: 700;
        line-height: 1.15;
        font-variant-numeric: tabular-nums;
        letter-spacing: -0.02em;
      }

      .metric-value.is-manual {
        color: var(--accent);
      }

      .metric-value.is-auto {
        color: var(--success);
      }

      .metric-value.is-blocked {
        color: var(--violet);
      }

      .metric-label {
        font-size: 10.5px;
        font-weight: 500;
        color: var(--text-secondary);
        margin-top: 2px;
      }

      .actions-section {
        display: flex;
        flex-direction: column;
        gap: 7px;
      }

      .actions-row {
        display: flex;
        align-items: stretch;
        gap: 7px;
      }

      .primary-btn {
        appearance: none;
        flex: 1;
        min-width: 0;
        border: none;
        border-radius: 11px;
        padding: 10px 12px;
        background: linear-gradient(180deg, #1b8eff 0%, #0075eb 100%);
        color: #ffffff;
        font-family: inherit;
        font-size: 12.8px;
        font-weight: 600;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        cursor: pointer;
        box-shadow: 0 4px 14px rgba(10, 132, 255, 0.32), inset 0 1px 0 rgba(255, 255, 255, 0.25);
        transition: filter 120ms ease, transform 80ms ease;
      }

      .primary-btn:hover {
        filter: brightness(1.05);
      }

      .primary-btn:active {
        transform: scale(0.985);
      }

      .primary-btn.is-active {
        background: #3a3a3c;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.24);
      }

      .btn-main {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }

      .btn-icon {
        width: 14px;
        height: 14px;
        flex-shrink: 0;
      }

      .btn-label {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .shortcut-hint {
        font-family: inherit;
        font-size: 10px;
        font-weight: 500;
        padding: 2px 6px;
        border-radius: 5px;
        background: rgba(255, 255, 255, 0.22);
        color: rgba(255, 255, 255, 0.95);
        flex-shrink: 0;
      }

      .reset-btn {
        appearance: none;
        border: 1px solid var(--border);
        border-radius: 11px;
        padding: 0 11px;
        background: var(--surface);
        color: var(--accent);
        font-family: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        flex-shrink: 0;
        box-shadow: var(--specular);
        transition: background 120ms ease, transform 80ms ease;
      }

      .reset-btn:hover {
        background: var(--accent-soft);
      }

      .reset-btn:active {
        transform: scale(0.97);
      }

      .card {
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 14px;
        padding: 10px 11px;
        box-shadow: var(--specular);
      }

      .setting-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }

      .setting-row.compact {
        margin-bottom: 8px;
      }

      .setting-title {
        font-size: 13px;
        font-weight: 600;
        color: var(--text);
      }

      .setting-title.small {
        font-size: 12px;
        font-weight: 500;
      }

      .setting-subtitle {
        font-size: 11.2px;
        color: var(--text-secondary);
      }

      .mono-host {
        font-weight: 600;
        color: var(--text);
      }

      .divider {
        height: 1px;
        background: var(--border);
        margin: 8px 0;
      }

      .auto-details-wrap {
        display: grid;
        grid-template-rows: 0fr;
        opacity: 0;
        transition: grid-template-rows 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease;
      }

      .auto-details-wrap.is-open {
        grid-template-rows: 1fr;
        opacity: 1;
      }

      .auto-details {
        overflow: hidden;
      }

      .switch {
        position: relative;
        display: inline-block;
        width: 38px;
        height: 22px;
        flex-shrink: 0;
      }

      .switch.small {
        width: 32px;
        height: 18px;
      }

      .switch.micro {
        width: 28px;
        height: 16px;
      }

      .switch input {
        opacity: 0;
        width: 0;
        height: 0;
      }

      .slider {
        position: absolute;
        inset: 0;
        background: var(--switch-off);
        border-radius: 999px;
        cursor: pointer;
        transition: background 160ms ease;
      }

      .slider::before {
        content: "";
        position: absolute;
        width: 16px;
        height: 16px;
        left: 3px;
        top: 3px;
        background: #ffffff;
        border-radius: 50%;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
        transition: transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
      }

      .switch.small .slider::before {
        width: 12px;
        height: 12px;
      }

      .switch.micro .slider::before {
        width: 10px;
        height: 10px;
      }

      .switch input:checked + .slider {
        background: var(--accent);
      }

      .switch input:checked + .slider::before {
        transform: translateX(16px);
      }

      .switch.small input:checked + .slider::before {
        transform: translateX(14px);
      }

      .switch.micro input:checked + .slider::before {
        transform: translateX(12px);
      }

      .categories {
        display: flex;
        flex-direction: column;
        gap: 5px;
      }

      .check-row {
        position: relative;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 5px 7px;
        border-radius: 10px;
        background: var(--surface-muted);
        font-size: 12px;
        font-weight: 500;
        color: var(--text);
        cursor: pointer;
        user-select: none;
        transition: background 140ms ease, opacity 140ms ease;
      }

      .check-row:hover {
        background: var(--surface-hover);
      }

      .check-row input[type="checkbox"] {
        position: absolute;
        opacity: 0;
        width: 0;
        height: 0;
        pointer-events: none;
      }

      .check-row:has(input:not(:checked)) {
        opacity: 0.56;
      }

      .cat-badge {
        width: 24px;
        height: 24px;
        border-radius: 7px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }

      .cat-badge.is-cookies {
        background: var(--cat-cookies-soft);
        color: var(--cat-cookies);
      }

      .cat-badge.is-modals {
        background: var(--cat-modals-soft);
        color: var(--cat-modals);
      }

      .cat-badge.is-promos {
        background: var(--cat-promos-soft);
        color: var(--cat-promos);
      }

      .cat-badge.is-widgets {
        background: var(--cat-widgets-soft);
        color: var(--cat-widgets);
      }

      .cat-badge.is-redirects {
        background: var(--cat-redirects-soft);
        color: var(--cat-redirects);
      }

      .cat-icon {
        width: 13.5px;
        height: 13.5px;
      }

      .cat-label {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .cat-count {
        font-size: 10px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
        padding: 1px 6px;
        border-radius: 999px;
        flex-shrink: 0;
      }

      .cat-count.is-cookies {
        background: var(--cat-cookies-soft);
        color: var(--cat-cookies);
      }

      .cat-count.is-modals {
        background: var(--cat-modals-soft);
        color: var(--cat-modals);
      }

      .cat-count.is-promos {
        background: var(--cat-promos-soft);
        color: var(--cat-promos);
      }

      .cat-count.is-widgets {
        background: var(--cat-widgets-soft);
        color: var(--cat-widgets);
      }

      .cat-count.is-redirects {
        background: var(--cat-redirects-soft);
        color: var(--cat-redirects);
      }

      .cat-check {
        width: 16px;
        height: 16px;
        border-radius: 999px;
        border: 1.5px solid var(--switch-off);
        background: transparent;
        color: #ffffff;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        transition: background 140ms ease, border-color 140ms ease;
      }

      .cat-check svg {
        width: 10px;
        height: 10px;
        opacity: 0;
        transform: scale(0.7);
        transition: opacity 120ms ease, transform 120ms ease;
      }

      .check-row input:checked ~ .cat-check {
        background: var(--accent);
        border-color: var(--accent);
      }

      .check-row input:checked ~ .cat-check svg {
        opacity: 1;
        transform: scale(1);
      }

      .sub-check-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 11px;
        color: var(--text-secondary);
        margin: -1px 0 2px 30px;
        padding: 4px 8px;
        border-radius: 8px;
        background: var(--surface-muted);
      }

      .sub-check-label {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .section-header {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-bottom: 7px;
      }

      .section-title {
        font-size: 10px;
        font-weight: 650;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: var(--text-secondary);
      }

      .section-hint {
        margin-left: auto;
        font-size: 10.5px;
        color: var(--text-secondary);
      }

      .count-pill {
        font-size: 10px;
        font-weight: 650;
        font-variant-numeric: tabular-nums;
        color: var(--accent);
        background: var(--accent-soft);
        padding: 1px 7px;
        border-radius: 999px;
      }

      .section-header .count-pill {
        margin-left: auto;
      }

      .section-hint:not([hidden]) + .count-pill {
        margin-left: 0;
      }

      .empty-state {
        display: flex;
        flex-direction: column;
        align-items: center;
        text-align: center;
        padding: 8px 6px 4px;
        color: var(--text-secondary);
      }

      .empty-icon {
        width: 20px;
        height: 20px;
        margin-bottom: 4px;
        opacity: 0.55;
      }

      .empty-text {
        font-size: 12px;
        font-weight: 500;
        color: var(--text);
      }

      .empty-sub {
        font-size: 11px;
        color: var(--text-secondary);
        margin-top: 2px;
      }

      .hidden-groups {
        display: flex;
        flex-direction: column;
        gap: 7px;
      }

      .group {
        border: 1px solid var(--border);
        border-radius: 10px;
        padding: 5px 7px;
        background: var(--surface-muted);
      }

      .group-summary {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 11.2px;
        font-weight: 600;
        color: var(--text-secondary);
        cursor: pointer;
        list-style: none;
        user-select: none;
        padding: 1px;
      }

      .group-summary::-webkit-details-marker {
        display: none;
      }

      .group-count {
        font-size: 10px;
        font-weight: 650;
        font-variant-numeric: tabular-nums;
        color: var(--text-secondary);
        background: var(--surface);
        padding: 0 6px;
        border-radius: 999px;
      }

      .hidden-list {
        display: flex;
        flex-direction: column;
        gap: 5px;
        margin-top: 6px;
        max-height: 146px;
        overflow-y: auto;
      }

      .hidden-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 8px;
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 9px;
        transition: opacity 160ms ease, transform 160ms ease, border-color 140ms ease, box-shadow 140ms ease;
      }

      .hidden-item.is-peekable:hover {
        border-color: rgba(10, 132, 255, 0.45);
        box-shadow: 0 0 0 2px var(--accent-soft);
      }

      .hidden-item.is-removing {
        opacity: 0;
        transform: translateX(8px);
      }

      .hidden-item-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--accent);
        flex-shrink: 0;
      }

      .hidden-item-dot.is-auto {
        background: var(--success);
      }

      .hidden-item-dot.is-redirect {
        background: var(--violet);
      }

      .hidden-item-info {
        flex: 1;
        min-width: 0;
      }

      .hidden-item-label {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 11.8px;
        font-weight: 500;
        color: var(--text);
      }

      .hidden-item-sub {
        font-size: 10.2px;
        color: var(--text-secondary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .hidden-item-sub.is-selector {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      }

      .restore-btn {
        appearance: none;
        border: none;
        background: var(--accent-soft);
        color: var(--accent);
        font-family: inherit;
        font-size: 10.8px;
        font-weight: 600;
        padding: 3px 8px;
        border-radius: 7px;
        cursor: pointer;
        flex-shrink: 0;
        transition: background 120ms ease, color 120ms ease;
      }

      .restore-btn:hover {
        background: var(--danger-soft);
        color: var(--danger);
      }

      .footer {
        font-size: 10.8px;
        color: var(--text-secondary);
        text-align: center;
        line-height: 1.35;
      }

      @media (prefers-reduced-motion: reduce) {
        *,
        *::before,
        *::after {
          animation-duration: 0.01ms !important;
          animation-iteration-count: 1 !important;
          transition-duration: 0.01ms !important;
        }
      }
    `;

    const iconUrl = chrome.runtime.getURL("icons/icon48.png");

    const backdrop = document.createElement("div");
    backdrop.className = "backdrop";
    backdrop.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeFloatingPanel();
    });

    const panel = document.createElement("div");
    panel.className = "panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Distraction Control");
    panel.innerHTML = `
      <header class="header">
        <div class="brand">
          <img class="brand-icon" src="${iconUrl}" alt="" width="30" height="30">
          <div class="brand-text">
            <h1 class="title">Distraction Control</h1>
            <div class="host-row">
              <span class="site-badge" id="dc-site-badge"></span>
              <span class="hostname" id="dc-host"></span>
            </div>
          </div>
        </div>
        <div class="header-right">
          <button type="button" class="status-pill" id="dc-status-pill" title="Click to toggle Auto-Hide on this site">
            <span class="status-dot"></span>
            <span id="dc-status-text">Off</span>
          </button>
          <button type="button" class="close-btn" id="dc-close-btn" title="Close (Esc)" aria-label="Close">×</button>
        </div>
      </header>

      <section class="metrics-strip" aria-label="Page protection summary">
        <div class="metric-card">
          <div class="metric-value is-manual" id="dc-metric-manual">0</div>
          <div class="metric-label">Manual</div>
        </div>
        <div class="metric-card">
          <div class="metric-value is-auto" id="dc-metric-auto">0</div>
          <div class="metric-label">Auto-hidden</div>
        </div>
        <div class="metric-card">
          <div class="metric-value is-blocked" id="dc-metric-blocked">0</div>
          <div class="metric-label">Redirects</div>
        </div>
      </section>

      <section class="actions-section">
        <div class="actions-row">
          <button type="button" class="primary-btn" id="dc-picker-btn">
            <span class="btn-main">
              <svg class="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="8.5"/>
                <path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/>
              </svg>
              <span class="btn-label" id="dc-picker-label">Hide Distracting Items</span>
            </span>
            <kbd class="shortcut-hint">Alt+⇧+H</kbd>
          </button>
          <button type="button" class="reset-btn" id="dc-show-all-btn" hidden title="Restore all hidden items on this page">
            Reset (<span id="dc-total-restorable">0</span>)
          </button>
        </div>
      </section>

      <section class="card">
        <div class="setting-row">
          <div>
            <div class="setting-title">Auto-Hide Shield</div>
            <div class="setting-subtitle">Zero-delay overlay &amp; redirect defense</div>
          </div>
          <label class="switch" aria-label="Toggle Auto-Hide Shield">
            <input type="checkbox" id="dc-auto-global">
            <span class="slider"></span>
          </label>
        </div>

        <div class="auto-details-wrap" id="dc-auto-wrap">
          <div class="auto-details">
            <div class="divider"></div>
            <div class="setting-row compact">
              <div class="setting-title small">Active on <span class="mono-host" id="dc-site-host"></span></div>
              <label class="switch small" aria-label="Toggle Auto-Hide for this site">
                <input type="checkbox" id="dc-auto-site" checked>
                <span class="slider"></span>
              </label>
            </div>

            <div class="categories">
              <label class="check-row" data-cat="cookies">
                <input type="checkbox" id="dc-cat-cookies" checked>
                <span class="cat-badge is-cookies" aria-hidden="true">
                  <svg class="cat-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M13.5 8a5.5 5.5 0 1 1-5.5-5.5 2.2 2.2 0 0 0 2.5 2.5 2.2 2.2 0 0 0 3 3Z"/>
                    <circle cx="6.2" cy="7.2" r="0.7" fill="currentColor" stroke="none"/>
                    <circle cx="9" cy="10" r="0.7" fill="currentColor" stroke="none"/>
                    <circle cx="6.5" cy="10.8" r="0.6" fill="currentColor" stroke="none"/>
                  </svg>
                </span>
                <span class="cat-label">Cookie banners</span>
                <span class="cat-count is-cookies" id="dc-cnt-cookies" hidden>0</span>
                <span class="cat-check" aria-hidden="true">
                  <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2 4.8 8.5 9.5 3.8"/></svg>
                </span>
              </label>

              <div class="sub-check-row" id="dc-prefer-reject-row">
                <span class="sub-check-label">Prefer “Reject All” before hiding</span>
                <label class="switch micro" aria-label="Prefer Reject All before hiding cookie banners">
                  <input type="checkbox" id="dc-prefer-reject">
                  <span class="slider"></span>
                </label>
              </div>

              <label class="check-row" data-cat="modals">
                <input type="checkbox" id="dc-cat-modals" checked>
                <span class="cat-badge is-modals" aria-hidden="true">
                  <svg class="cat-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="2" y="3" width="12" height="10" rx="2"/>
                    <path d="M2 6h12"/>
                    <path d="M6.5 9.5h3"/>
                  </svg>
                </span>
                <span class="cat-label">Newsletters &amp; modals</span>
                <span class="cat-count is-modals" id="dc-cnt-modals" hidden>0</span>
                <span class="cat-check" aria-hidden="true">
                  <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2 4.8 8.5 9.5 3.8"/></svg>
                </span>
              </label>

              <label class="check-row" data-cat="promos">
                <input type="checkbox" id="dc-cat-promos" checked>
                <span class="cat-badge is-promos" aria-hidden="true">
                  <svg class="cat-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="4.5" y="1.8" width="7" height="12.4" rx="1.6"/>
                    <path d="M7.2 11.8h1.6"/>
                  </svg>
                </span>
                <span class="cat-label">Floating promos &amp; apps</span>
                <span class="cat-count is-promos" id="dc-cnt-promos" hidden>0</span>
                <span class="cat-check" aria-hidden="true">
                  <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2 4.8 8.5 9.5 3.8"/></svg>
                </span>
              </label>

              <label class="check-row" data-cat="widgets">
                <input type="checkbox" id="dc-cat-widgets" checked>
                <span class="cat-badge is-widgets" aria-hidden="true">
                  <svg class="cat-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3 3.5h10a1.5 1.5 0 0 1 1.5 1.5v5.5A1.5 1.5 0 0 1 13 12H7.2L4 14v-2H3a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 3 3.5Z"/>
                  </svg>
                </span>
                <span class="cat-label">Chat widgets</span>
                <span class="cat-count is-widgets" id="dc-cnt-widgets" hidden>0</span>
                <span class="cat-check" aria-hidden="true">
                  <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2 4.8 8.5 9.5 3.8"/></svg>
                </span>
              </label>

              <label class="check-row" data-cat="redirects">
                <input type="checkbox" id="dc-cat-redirects" checked>
                <span class="cat-badge is-redirects" aria-hidden="true">
                  <svg class="cat-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M8 1.8 13 3.8v3.9c0 3.2-2.1 5.6-5 6.5-2.9-.9-5-3.3-5-6.5V3.8L8 1.8Z"/>
                    <path d="m6 6 4 4"/>
                  </svg>
                </span>
                <span class="cat-label">Ad redirects (new tabs)</span>
                <span class="cat-count is-redirects" id="dc-cnt-redirects" hidden>0</span>
                <span class="cat-check" aria-hidden="true">
                  <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2 4.8 8.5 9.5 3.8"/></svg>
                </span>
              </label>
            </div>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="section-header">
          <span class="section-title">Hidden on this site</span>
          <span class="section-hint" id="dc-peek-hint" hidden>Hover to peek</span>
          <span class="count-pill" id="dc-list-count">0</span>
        </div>

        <div class="empty-state" id="dc-empty-state">
          <svg class="empty-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z"/>
            <circle cx="12" cy="12" r="2.8"/>
          </svg>
          <div class="empty-text">Nothing hidden on this page yet.</div>
          <div class="empty-sub">Click “Hide Distracting Items” or enable Auto-Hide.</div>
        </div>

        <div class="hidden-groups" id="dc-hidden-groups" hidden>
          <details class="group" id="dc-auto-group" open hidden>
            <summary class="group-summary">
              <span>Auto-hidden &amp; blocked</span>
              <span class="group-count" id="dc-auto-group-count">0</span>
            </summary>
            <div class="hidden-list" id="dc-auto-list"></div>
          </details>

          <details class="group" id="dc-manual-group" open hidden>
            <summary class="group-summary">
              <span>Manually hidden</span>
              <span class="group-count" id="dc-manual-group-count">0</span>
            </summary>
            <div class="hidden-list" id="dc-manual-list"></div>
          </details>
        </div>
      </section>

      <footer class="footer">
        Click to select · <strong>↑/↓</strong> adjust depth · <strong>Shift+Click</strong> instant
      </footer>
    `;

    panelShadow.append(style, backdrop, panel);
    document.documentElement.appendChild(panelHost);

    const q = (id) => panelShadow.getElementById(id);
    panelEls = {
      panel,
      siteBadge: q("dc-site-badge"),
      host: q("dc-host"),
      statusPill: q("dc-status-pill"),
      statusText: q("dc-status-text"),
      closeBtn: q("dc-close-btn"),
      metricManual: q("dc-metric-manual"),
      metricAuto: q("dc-metric-auto"),
      metricBlocked: q("dc-metric-blocked"),
      pickerBtn: q("dc-picker-btn"),
      pickerLabel: q("dc-picker-label"),
      showAllBtn: q("dc-show-all-btn"),
      totalRestorable: q("dc-total-restorable"),
      autoGlobal: q("dc-auto-global"),
      autoWrap: q("dc-auto-wrap"),
      siteHost: q("dc-site-host"),
      autoSite: q("dc-auto-site"),
      catCookies: q("dc-cat-cookies"),
      preferRejectRow: q("dc-prefer-reject-row"),
      preferReject: q("dc-prefer-reject"),
      catModals: q("dc-cat-modals"),
      catPromos: q("dc-cat-promos"),
      catWidgets: q("dc-cat-widgets"),
      catRedirects: q("dc-cat-redirects"),
      cntCookies: q("dc-cnt-cookies"),
      cntModals: q("dc-cnt-modals"),
      cntPromos: q("dc-cnt-promos"),
      cntWidgets: q("dc-cnt-widgets"),
      cntRedirects: q("dc-cnt-redirects"),
      peekHint: q("dc-peek-hint"),
      listCount: q("dc-list-count"),
      emptyState: q("dc-empty-state"),
      hiddenGroups: q("dc-hidden-groups"),
      autoGroup: q("dc-auto-group"),
      autoGroupCount: q("dc-auto-group-count"),
      autoList: q("dc-auto-list"),
      manualGroup: q("dc-manual-group"),
      manualGroupCount: q("dc-manual-group-count"),
      manualList: q("dc-manual-list"),
    };

    panelEls.host.textContent = HOSTNAME;
    panelEls.siteHost.textContent = HOSTNAME;

    // Populate site favicon or crisp initial letter badge
    const fallbackLetter = HOSTNAME.replace(/^www\./i, "").charAt(0).toUpperCase() || "•";
    const iconLink = document.querySelector('link[rel~="icon"], link[rel="shortcut icon"]');
    if (iconLink && iconLink.href && /^https?:\/\//i.test(iconLink.href)) {
      const favImg = document.createElement("img");
      favImg.src = iconLink.href;
      favImg.alt = "";
      favImg.addEventListener("error", () => {
        panelEls.siteBadge.textContent = fallbackLetter;
      });
      panelEls.siteBadge.appendChild(favImg);
    } else {
      panelEls.siteBadge.textContent = fallbackLetter;
    }

    panelEls.closeBtn.addEventListener("click", () => closeFloatingPanel());

    panelEls.statusPill.addEventListener("click", () => {
      if (!settings.autoHideEnabled) {
        settings.autoHideEnabled = true;
        delete settings.disabledAutoHideSites[HOSTNAME];
      } else if (settings.disabledAutoHideSites[HOSTNAME]) {
        delete settings.disabledAutoHideSites[HOSTNAME];
      } else {
        settings.disabledAutoHideSites[HOSTNAME] = true;
      }
      autoHidePausedForSession = false;
      saveSettingsFromPanel();
      if (isAutoHideActiveOnSite()) {
        runAutoHide();
        ensureMutationObserver();
      } else {
        restoreAutoHiddenElements();
      }
      renderFloatingPanel();
    });

    panelEls.pickerBtn.addEventListener("click", () => {
      clearPeekOverlay();
      if (pickerActive) {
        stopPicker();
        renderFloatingPanel();
      } else {
        closeFloatingPanel();
        startPicker();
      }
    });

    panelEls.showAllBtn.addEventListener("click", async () => {
      clearPeekOverlay();
      await showAllHidden();
      renderFloatingPanel();
    });

    panelEls.autoGlobal.addEventListener("change", () => {
      settings.autoHideEnabled = panelEls.autoGlobal.checked;
      autoHidePausedForSession = false;
      saveSettingsFromPanel();
      if (isAutoHideActiveOnSite()) {
        runAutoHide();
        ensureMutationObserver();
      } else {
        restoreAutoHiddenElements();
      }
      renderFloatingPanel();
    });

    panelEls.autoSite.addEventListener("change", () => {
      if (panelEls.autoSite.checked) {
        delete settings.disabledAutoHideSites[HOSTNAME];
      } else {
        settings.disabledAutoHideSites[HOSTNAME] = true;
      }
      autoHidePausedForSession = false;
      saveSettingsFromPanel();
      if (isAutoHideActiveOnSite()) {
        runAutoHide();
        ensureMutationObserver();
      } else {
        restoreAutoHiddenElements();
      }
      renderFloatingPanel();
    });

    panelEls.preferReject.addEventListener("change", () => {
      settings.preferRejectCookies = panelEls.preferReject.checked;
      saveSettingsFromPanel();
      if (isAutoHideActiveOnSite()) {
        runAutoHide();
      }
      setTimeout(renderFloatingPanel, 200);
    });

    const onCategoryToggle = () => {
      settings.categories = {
        cookies: panelEls.catCookies.checked,
        modals: panelEls.catModals.checked,
        promos: panelEls.catPromos.checked,
        widgets: panelEls.catWidgets.checked,
        redirects: panelEls.catRedirects.checked,
      };
      saveSettingsFromPanel();
      restoreAutoHiddenElements();
      if (isAutoHideActiveOnSite()) {
        runAutoHide();
      }
      renderFloatingPanel();
    };

    panelEls.catCookies.addEventListener("change", onCategoryToggle);
    panelEls.catModals.addEventListener("change", onCategoryToggle);
    panelEls.catPromos.addEventListener("change", onCategoryToggle);
    panelEls.catWidgets.addEventListener("change", onCategoryToggle);
    panelEls.catRedirects.addEventListener("change", onCategoryToggle);
  }

  function renderFloatingPanel() {
    if (!panelOpen || !panelEls) return;

    const b = getAutoHiddenBreakdown();
    const autoCount = countAutoHidden();
    const restorable = manualRules.length + autoCount;
    const autoAndBlocked = autoCount + blockedRedirectsCount;
    const total = restorable + blockedRedirectsCount;

    panelEls.metricManual.textContent = String(manualRules.length);
    panelEls.metricAuto.textContent = String(autoCount);
    panelEls.metricBlocked.textContent = String(blockedRedirectsCount);

    const setPill = (el, n) => {
      el.hidden = n <= 0;
      if (n > 0) el.textContent = String(n);
    };
    setPill(panelEls.cntCookies, b.cookies);
    setPill(panelEls.cntModals, b.modals);
    setPill(panelEls.cntPromos, b.promos);
    setPill(panelEls.cntWidgets, b.widgets);
    setPill(panelEls.cntRedirects, blockedRedirectsCount);

    panelEls.statusPill.classList.remove("is-active", "is-paused");
    if (!settings.autoHideEnabled) {
      panelEls.statusText.textContent = "Off";
      panelEls.statusPill.title = "Click to enable Auto-Hide Shield";
    } else if (settings.disabledAutoHideSites[HOSTNAME]) {
      panelEls.statusPill.classList.add("is-paused");
      panelEls.statusText.textContent = "Paused";
      panelEls.statusPill.title = `Click to resume Auto-Hide on ${HOSTNAME}`;
    } else {
      panelEls.statusPill.classList.add("is-active");
      panelEls.statusText.textContent = "Active";
      panelEls.statusPill.title = `Click to pause Auto-Hide on ${HOSTNAME}`;
    }

    panelEls.pickerBtn.classList.toggle("is-active", pickerActive);
    panelEls.pickerLabel.textContent = pickerActive ? "Done Hiding" : "Hide Distracting Items";
    panelEls.showAllBtn.hidden = restorable === 0;
    panelEls.totalRestorable.textContent = String(restorable);

    panelEls.autoGlobal.checked = settings.autoHideEnabled;
    panelEls.autoWrap.classList.toggle("is-open", settings.autoHideEnabled);
    panelEls.autoSite.checked = !settings.disabledAutoHideSites[HOSTNAME];
    panelEls.catCookies.checked = settings.categories.cookies;
    panelEls.preferReject.checked = settings.preferRejectCookies;
    panelEls.preferRejectRow.hidden = !settings.categories.cookies;
    panelEls.catModals.checked = settings.categories.modals;
    panelEls.catPromos.checked = settings.categories.promos;
    panelEls.catWidgets.checked = settings.categories.widgets;
    panelEls.catRedirects.checked = settings.categories.redirects;

    panelEls.listCount.textContent = String(total);
    panelEls.peekHint.hidden = manualRules.length === 0;
    if (total === 0) {
      panelEls.emptyState.hidden = false;
      panelEls.hiddenGroups.hidden = true;
      panelEls.autoList.textContent = "";
      panelEls.manualList.textContent = "";
      return;
    }

    panelEls.emptyState.hidden = true;
    panelEls.hiddenGroups.hidden = false;

    panelEls.autoList.textContent = "";
    if (autoAndBlocked > 0) {
      panelEls.autoGroup.hidden = false;
      panelEls.autoGroupCount.textContent = String(autoAndBlocked);

      if (autoCount > 0) {
        const row = document.createElement("div");
        row.className = "hidden-item";

        const dot = document.createElement("span");
        dot.className = "hidden-item-dot is-auto";

        const info = document.createElement("div");
        info.className = "hidden-item-info";
        const label = document.createElement("div");
        label.className = "hidden-item-label";
        label.textContent = `Auto-hidden items (${autoCount})`;
        info.appendChild(label);

        const parts = [];
        if (b.cookies > 0) parts.push(`${b.cookies} cookie`);
        if (b.modals > 0) parts.push(`${b.modals} modal`);
        if (b.promos > 0) parts.push(`${b.promos} promo`);
        if (b.widgets > 0) parts.push(`${b.widgets} widget`);
        if (parts.length > 0) {
          const sub = document.createElement("div");
          sub.className = "hidden-item-sub";
          sub.textContent = parts.join(" · ");
          info.appendChild(sub);
        }

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "restore-btn";
        btn.textContent = "Restore";
        btn.addEventListener("click", () => {
          row.classList.add("is-removing");
          autoHidePausedForSession = true;
          restoreAutoHiddenElements();
          setTimeout(renderFloatingPanel, 140);
        });

        row.append(dot, info, btn);
        panelEls.autoList.appendChild(row);
      }

      if (blockedRedirectsCount > 0) {
        const row = document.createElement("div");
        row.className = "hidden-item";
        const dot = document.createElement("span");
        dot.className = "hidden-item-dot is-redirect";
        const info = document.createElement("div");
        info.className = "hidden-item-info";
        const label = document.createElement("div");
        label.className = "hidden-item-label";
        label.textContent = `Blocked ad redirects (${blockedRedirectsCount})`;
        info.appendChild(label);
        row.append(dot, info);
        panelEls.autoList.appendChild(row);
      }
    } else {
      panelEls.autoGroup.hidden = true;
    }

    panelEls.manualList.textContent = "";
    if (manualRules.length > 0) {
      panelEls.manualGroup.hidden = false;
      panelEls.manualGroupCount.textContent = String(manualRules.length);

      for (const rule of manualRules) {
        const row = document.createElement("div");
        row.className = "hidden-item is-peekable";

        const dot = document.createElement("span");
        dot.className = "hidden-item-dot";

        const info = document.createElement("div");
        info.className = "hidden-item-info";

        const label = document.createElement("div");
        label.className = "hidden-item-label";
        label.textContent = rule.label || rule.selector;
        label.title = rule.selector;

        const sel = document.createElement("div");
        sel.className = "hidden-item-sub is-selector";
        sel.textContent = rule.selector;
        sel.title = rule.selector;

        info.append(label, sel);

        const startPeek = () => showPeekOverlay(rule.selector);
        const stopPeek = () => clearPeekOverlay();
        row.addEventListener("mouseenter", startPeek);
        row.addEventListener("mouseleave", stopPeek);

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "restore-btn";
        btn.textContent = "Restore";
        btn.title = "Restore this item";
        btn.setAttribute("aria-label", `Restore ${rule.label || rule.selector}`);
        btn.addEventListener("focus", startPeek);
        btn.addEventListener("blur", stopPeek);
        btn.addEventListener("click", async () => {
          row.classList.add("is-removing");
          clearPeekOverlay();
          await removeRuleBySelector(rule.selector);
          setTimeout(renderFloatingPanel, 140);
        });

        row.append(dot, info, btn);
        panelEls.manualList.appendChild(row);
      }
    } else {
      panelEls.manualGroup.hidden = true;
    }
  }

  function onPanelKeyDown(e) {
    if (panelOpen && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeFloatingPanel();
    }
  }

  function openFloatingPanel() {
    buildFloatingPanel();
    panelOpen = true;
    renderFloatingPanel();
    requestAnimationFrame(() => {
      if (panelEls && panelEls.panel) {
        panelEls.panel.classList.add("is-open");
      }
    });
    window.addEventListener("keydown", onPanelKeyDown, true);
  }

  function closeFloatingPanel() {
    if (!panelOpen) return;
    clearPeekOverlay();
    panelOpen = false;
    window.removeEventListener("keydown", onPanelKeyDown, true);
    if (panelEls && panelEls.panel) {
      panelEls.panel.classList.remove("is-open");
    }
    const hostToRemove = panelHost;
    setTimeout(() => {
      if (!panelOpen && hostToRemove && hostToRemove.isConnected) {
        hostToRemove.remove();
        if (panelHost === hostToRemove) {
          panelHost = null;
          panelShadow = null;
          panelEls = null;
        }
      }
    }, 180);
  }

  function toggleFloatingPanel() {
    if (panelOpen) closeFloatingPanel();
    else openFloatingPanel();
  }

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------

  async function init() {
    await loadStateFromStorage();
    wirePickerGuard();
    syncDocumentGuardAttrs();
    applyManualHideStyle();
    if (manualRules.length > 0) {
      maybeUnlockScroll();
    }
    if (isAutoHideActiveOnSite()) {
      runAutoHide();
      ensureMutationObserver();
    }
    notifyBadge();
  }

  init();
})();
