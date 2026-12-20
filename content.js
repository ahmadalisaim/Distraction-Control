// Distraction Control — Content Script
// Safari-inspired "Hide Distracting Items" picker + optional Auto-Hide engine.

(() => {
  if (window.__distractionControlLoaded) return;
  window.__distractionControlLoaded = true;

  const HOSTNAME = location.hostname || "local";
  const SHADOW_HOST_ID = "dc-extension-root";
  const MANUAL_STYLE_ID = "dc-manual-hide-style";
  const SCROLL_UNLOCK_STYLE_ID = "dc-scroll-unlock-style";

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
  const undoStack = []; // { selector, label, createdAt }

  let shadowHost = null;
  let shadowRoot = null;
  let ui = null;

  let mutationObserver = null;
  let autoHideTimer = null;
  let animCanvas = null;
  let animCtx = null;
  let animRafId = null;
  let activeParticles = [];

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
    if (shadowHost && (el === shadowHost || shadowHost.contains(el))) {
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
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      }

      .dc-layer {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 2147483647;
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
        border: 2px solid #0A84FF;
        background: rgba(10, 132, 255, 0.14);
        border-radius: 6px;
        box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.35), 0 8px 24px rgba(10, 132, 255, 0.18);
        transition: top 55ms ease-out, left 55ms ease-out, width 55ms ease-out, height 55ms ease-out;
        box-sizing: border-box;
      }

      .dc-highlight.is-locked {
        background: rgba(10, 132, 255, 0.12);
        border-color: #0A84FF;
        box-shadow:
          0 0 0 9999px rgba(0, 0, 0, 0.34),
          0 0 0 3px rgba(10, 132, 255, 0.32),
          0 12px 32px rgba(0, 0, 0, 0.25);
      }

      .dc-tag-badge {
        position: absolute;
        top: -24px;
        left: -2px;
        max-width: 300px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        background: #0A84FF;
        color: #FFFFFF;
        font-size: 11px;
        font-weight: 600;
        line-height: 1;
        padding: 4px 8px;
        border-radius: 6px 6px 6px 2px;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.22);
      }

      .dc-tag-badge.is-inside {
        top: 6px;
        left: 6px;
        border-radius: 6px;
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
    `;

    const layer = document.createElement("div");
    layer.className = "dc-layer";

    const shield = document.createElement("div");
    shield.className = "dc-shield";

    animCanvas = document.createElement("canvas");
    animCanvas.className = "dc-canvas";

    const highlight = document.createElement("div");
    highlight.className = "dc-highlight";

    const tagBadge = document.createElement("div");
    tagBadge.className = "dc-tag-badge";
    highlight.appendChild(tagBadge);

    const confirmPill = document.createElement("div");
    confirmPill.className = "dc-confirm-pill";

    const pillParentBtn = document.createElement("button");
    pillParentBtn.type = "button";
    pillParentBtn.className = "dc-icon-btn";
    pillParentBtn.title = "Select parent element (ArrowUp)";
    pillParentBtn.textContent = "↑";

    const hideBtn = document.createElement("button");
    hideBtn.type = "button";
    hideBtn.className = "dc-hide-btn";
    hideBtn.textContent = "Hide";

    const cancelPillBtn = document.createElement("button");
    cancelPillBtn.type = "button";
    cancelPillBtn.className = "dc-icon-btn";
    cancelPillBtn.title = "Cancel selection (Esc)";
    cancelPillBtn.textContent = "×";

    confirmPill.append(pillParentBtn, hideBtn, cancelPillBtn);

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

    toolbar.append(dot, status, parentBtn, undoBtn, dockBtn, doneBtn);
    layer.append(shield, animCanvas, highlight, confirmPill, toolbar);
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

    undoBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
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
      confirmPill,
      pillParentBtn,
      hideBtn,
      toolbar,
      status,
      parentBtn,
      undoBtn,
      dockBtn,
      doneBtn,
    };
  }

  function removeShadowUI() {
    if (shadowHost && activeParticles.length === 0) {
      shadowHost.remove();
      shadowHost = null;
      shadowRoot = null;
      ui = null;
      animCanvas = null;
      animCtx = null;
    }
  }

  function updateToolbarState() {
    if (!ui) return;
    ui.undoBtn.disabled = undoStack.length === 0;
    const canExpand = Boolean(lockedEl && lockedEl.parentElement && !isForbiddenTarget(lockedEl.parentElement));
    ui.parentBtn.disabled = !canExpand;
    ui.pillParentBtn.disabled = !canExpand;
    if (lockedEl) {
      ui.status.textContent = "Click Hide to confirm · ↑ for parent";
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
    ui.tagBadge.textContent = `${getCompactTagString(el)} · ${w}×${h}`;
    ui.tagBadge.classList.toggle("is-inside", rect.top < 28);

    if (isLocked) {
      const cx = Math.max(86, Math.min(window.innerWidth - 86, rect.left + rect.width / 2));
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
    lockedEl = parent;
    positionHighlight(lockedEl, true);
    updateToolbarState();
  }

  // ---------------------------------------------------------------------------
  // Dissolve particle animation (Safari-like vanish effect)
  // ---------------------------------------------------------------------------

  function triggerDissolveAnimation(rect) {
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

  async function confirmHideElement(el) {
    if (!el || isForbiddenTarget(el)) return;

    const rect = el.getBoundingClientRect();
    const selector = generateSelector(el);
    if (!selector) return;

    const label = getElementLabel(el);
    const createdAt = Date.now();

    lockedEl = null;
    hoveredEl = null;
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
    await saveManualRules();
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
    await saveManualRules();
  }

  async function removeRuleBySelector(selector) {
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
    pickerActive = true;
    hoveredEl = null;
    lockedEl = null;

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
      sendResponse({ pickerActive });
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

    return false;
  });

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
  });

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
