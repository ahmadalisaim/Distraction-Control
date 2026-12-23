// Distraction Control — Main-World Redirect & Popunder Guard
// Runs at document_start in MAIN world so it wraps window.open and synthetic
// anchor clicks before ad/popunder scripts run.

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
      // Cross-origin frame.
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
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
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

  // Track genuine user clicks on real <a> links and block invisible/hijack _blank links.
  window.addEventListener(
    "click",
    (e) => {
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
            st.position === "fixed" && !Number.isNaN(z) && z >= 1000000 && !(target.innerText || "").trim();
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
    },
    true
  );

  // Wrap window.open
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
        value: wrappedOpen,
        writable: true,
        configurable: true,
      });
    } catch {
      window.open = wrappedOpen;
    }
  }

  // Wrap HTMLAnchorElement.prototype.click to stop synthetic _blank / popunder redirects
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

  // Wrap HTMLFormElement.prototype.submit to stop sneaky <form target="_blank"> popunders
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
