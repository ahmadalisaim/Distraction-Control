// Distraction Control — Main-World Scriptlet & Redirect Guard
// Inspired by Brave's adblock-rust scriptlets (no-window-open-if + prevent-addEventListener).
// Runs at document_start in MAIN world in ALL frames before page/ad scripts execute.

(() => {
  if (window.__dcRedirectGuardInstalled) return;
  window.__dcRedirectGuardInstalled = true;

  const origWindowOpen = typeof window.open === "function" ? window.open.bind(window) : null;
  const origAnchorClick =
    typeof HTMLAnchorElement === "function" && HTMLAnchorElement.prototype.click
      ? HTMLAnchorElement.prototype.click
      : null;
  const origFormSubmit =
    typeof HTMLFormElement === "function" && HTMLFormElement.prototype.submit
      ? HTMLFormElement.prototype.submit
      : null;
  const origAddEventListener =
    typeof EventTarget === "function" && EventTarget.prototype.addEventListener
      ? EventTarget.prototype.addEventListener
      : null;

  let lastTrustedAnchor = null; // { href, origin, time }

  function getDocAttr(name) {
    try {
      if (document.documentElement && document.documentElement.getAttribute(name) === "1") {
        return true;
      }
      if (window.top && window.top !== window && window.top.document && window.top.document.documentElement) {
        return window.top.document.documentElement.getAttribute(name) === "1";
      }
    } catch {
      // Cross-origin frame: rely on frame_sync.js setting the attribute on this frame's documentElement.
    }
    return false;
  }

  function isPickerActive() {
    return getDocAttr("data-dc-picker-active");
  }

  function isBlockRedirectsEnabled() {
    return getDocAttr("data-dc-block-redirects");
  }

  function notifyBlocked(reason, url) {
    try {
      window.dispatchEvent(
        new CustomEvent("dc-redirect-blocked", {
          detail: { reason: String(reason || "popup"), url: String(url || "") },
        })
      );
    } catch {
      // Ignore.
    }
  }

  function resolveUrl(raw) {
    if (!raw || typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "about:blank") return null;
    try {
      return new URL(trimmed, location.href);
    } catch {
      return null;
    }
  }

  function isHiddenOrDetachedAnchor(a) {
    if (!a || !a.isConnected) return true;
    try {
      const style = getComputedStyle(a);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        parseFloat(style.opacity) <= 0.05
      ) {
        return true;
      }
      const rect = a.getBoundingClientRect();
      if (rect.width <= 2 || rect.height <= 2) return true;
    } catch {
      return false;
    }
    return false;
  }

  function makeFakeWindow() {
    const noop = () => {};
    const fakeLocation = {
      href: "about:blank",
      assign: noop,
      replace: noop,
      reload: noop,
      toString: () => "about:blank",
    };
    return {
      closed: false,
      opener: null,
      location: fakeLocation,
      focus: noop,
      blur: noop,
      close() {
        this.closed = true;
      },
      postMessage: noop,
      addEventListener: noop,
      removeEventListener: noop,
      document: {
        write: noop,
        writeln: noop,
        open: noop,
        close: noop,
        location: fakeLocation,
      },
    };
  }

  function matchesRecentTrustedAnchor(parsedUrl) {
    if (!lastTrustedAnchor) return false;
    if (Date.now() - lastTrustedAnchor.time > 1500) return false;
    if (!parsedUrl) return false;
    return lastTrustedAnchor.href === parsedUrl.href || lastTrustedAnchor.origin === parsedUrl.origin;
  }

  // ---------------------------------------------------------------------------
  // 1. Brave-style prevent-addEventListener scriptlet
  // Neutralizes global popunder/click-hijack listeners before they are even attached.
  // ---------------------------------------------------------------------------

  const POPUNDER_EVENTS = new Set([
    "click",
    "mousedown",
    "mouseup",
    "pointerdown",
    "pointerup",
    "touchstart",
    "touchend",
    "auxclick",
  ]);

  const POPUNDER_STRONG_RE =
    /\b(popunder|tabup|pop_under|pop_up_url|werefilledwit|woolderstrolld|dwarfydipso|coronisoralogy)\b/i;
  const POPUNDER_WINDOW_OPEN_RE = /\bwindow\.open\s*\(|(?<![.\w$])open\s*\(\s*['"]about:blank['"]/i;
  const POPUNDER_HIJACK_MARKER_RE =
    /\b(2147483647|createElement\s*\(\s*['"]a['"]|setAttribute\s*\(\s*['"]target['"]|_blank|pointer-events|z-index|zIndex|fromCharCode)\b/i;

  function isPopunderListener(target, type, listener) {
    if (!listener || !POPUNDER_EVENTS.has(String(type).toLowerCase())) return false;
    const isGlobalTarget =
      target === window ||
      target === document ||
      target === document.documentElement ||
      target === document.body;
    if (!isGlobalTarget) return false;

    const fn = typeof listener === "function" ? listener : listener.handleEvent;
    if (typeof fn !== "function") return false;

    let src = "";
    try {
      src = Function.prototype.toString.call(fn);
    } catch {
      return false;
    }
    if (!src || src.length > 25000) return false;

    if (POPUNDER_STRONG_RE.test(src)) return true;
    if (POPUNDER_WINDOW_OPEN_RE.test(src) && POPUNDER_HIJACK_MARKER_RE.test(src)) return true;
    return false;
  }

  if (origAddEventListener) {
    EventTarget.prototype.addEventListener = function dcWrappedAddEventListener(type, listener, options) {
      // Avoid noisy Chrome Permissions Policy warnings when page scripts attempt to attach deprecated 'unload'.
      if (type === "unload" && this === window) {
        return;
      }
      if (isBlockRedirectsEnabled() && isPopunderListener(this, type, listener)) {
        notifyBlocked("prevent-addEventListener", type);
        return;
      }
      return origAddEventListener.call(this, type, listener, options);
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Track genuine user clicks on real <a> links & block invisible/hijack links
  // ---------------------------------------------------------------------------

  const clickListener = (e) => {
    if (!e || !e.isTrusted) return;
    if (isPickerActive()) return;
    const target = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!target) return;

    const parsed = resolveUrl(target.getAttribute("href") || target.href);
    const targetAttr = (target.getAttribute("target") || "").toLowerCase();
    const isNewTab = targetAttr === "_blank" || targetAttr === "_new";
    const isCrossOrigin = parsed && parsed.origin !== location.origin;

    if (isBlockRedirectsEnabled() && (isNewTab || isCrossOrigin)) {
      let isHighZOverlay = false;
      try {
        const st = getComputedStyle(target);
        const z = parseInt(st.zIndex, 10);
        isHighZOverlay =
          (st.position === "fixed" || st.position === "absolute") &&
          !Number.isNaN(z) &&
          z >= 9999 &&
          !(target.innerText || "").trim();
      } catch {
        // Ignore.
      }
      if (isHiddenOrDetachedAnchor(target) || isHighZOverlay) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        notifyBlocked("auto-hijack-anchor", target.href);
        return;
      }
    }

    if (!isHiddenOrDetachedAnchor(target) && parsed) {
      lastTrustedAnchor = { href: parsed.href, origin: parsed.origin, time: Date.now() };
    }
  };

  if (origAddEventListener) {
    origAddEventListener.call(window, "click", clickListener, true);
  } else {
    window.addEventListener("click", clickListener, true);
  }

  // ---------------------------------------------------------------------------
  // 3. Brave-style no-window-open-if wrapper (prevents overwriting by ad scripts)
  // ---------------------------------------------------------------------------

  if (origWindowOpen) {
    const wrappedOpen = function dcWrappedOpen(url, target, features) {
      if (isPickerActive()) {
        notifyBlocked("picker-window-open", url);
        return makeFakeWindow();
      }

      if (isBlockRedirectsEnabled()) {
        const parsed = resolveUrl(url);
        const isBlank = !parsed;
        const isCrossOrigin = parsed && parsed.origin !== location.origin;

        if (isBlank || (isCrossOrigin && !matchesRecentTrustedAnchor(parsed))) {
          notifyBlocked("auto-window-open", url);
          return makeFakeWindow();
        }
      }

      return origWindowOpen(url, target, features);
    };

    try {
      Object.defineProperty(window, "open", {
        get() {
          return wrappedOpen;
        },
        set() {
          // Ignore attempts by ad scripts to restore or overwrite window.open.
        },
        configurable: false,
      });
    } catch {
      window.open = wrappedOpen;
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Wrap HTMLAnchorElement.prototype.click & HTMLFormElement.prototype.submit
  // ---------------------------------------------------------------------------

  if (origAnchorClick) {
    HTMLAnchorElement.prototype.click = function dcWrappedAnchorClick() {
      if (isPickerActive()) {
        notifyBlocked("picker-anchor-click", this.href);
        return;
      }

      if (isBlockRedirectsEnabled()) {
        const targetAttr = (this.getAttribute("target") || "").toLowerCase();
        const isNewTab = targetAttr === "_blank" || targetAttr === "_new";
        const parsed = resolveUrl(this.getAttribute("href") || this.href);
        const isCrossOrigin = parsed && parsed.origin !== location.origin;

        if ((isNewTab || isCrossOrigin) && (isHiddenOrDetachedAnchor(this) || !matchesRecentTrustedAnchor(parsed))) {
          notifyBlocked("auto-anchor-click", this.href);
          return;
        }
      }

      return origAnchorClick.apply(this, arguments);
    };
  }

  if (origFormSubmit) {
    HTMLFormElement.prototype.submit = function dcWrappedFormSubmit() {
      const targetAttr = (this.getAttribute("target") || "").toLowerCase();
      const isNewTab = targetAttr === "_blank" || targetAttr === "_new";
      const parsed = resolveUrl(this.getAttribute("action") || this.action);
      const isCrossOrigin = parsed && parsed.origin !== location.origin;

      if (isPickerActive() && isNewTab) {
        notifyBlocked("picker-form-submit", this.action);
        return;
      }

      if (isBlockRedirectsEnabled() && isNewTab && isCrossOrigin && !matchesRecentTrustedAnchor(parsed)) {
        notifyBlocked("auto-form-submit", this.action);
        return;
      }

      return origFormSubmit.apply(this, arguments);
    };
  }
})();
