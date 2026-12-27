// Distraction Control — Early Capture-Phase Event Guard (ISOLATED world)
// Runs at document_start BEFORE page/ad scripts attach window/document listeners.
// Prevents popunder/tabup redirects when Picker Mode is active.

(() => {
  if (window.__dcPickerGuardInstalled) return;
  window.__dcPickerGuardInstalled = true;

  const state = (window.__dcPickerGuard = {
    active: false,
    isFromOwnUI: null,
    onMouseMove: null,
    onClick: null,
    onKeyDown: null,
    lastContextTarget: null,
    lastContextX: 0,
    lastContextY: 0,
    lastContextTime: 0,
  });

  function isPickerActive() {
    if (state.active) return true;
    try {
      if (document.documentElement && document.documentElement.getAttribute("data-dc-picker-active") === "1") {
        return true;
      }
      if (window.top && window.top !== window && window.top.document && window.top.document.documentElement) {
        return window.top.document.documentElement.getAttribute("data-dc-picker-active") === "1";
      }
    } catch {
      // Cross-origin frame: rely on local state.
    }
    return false;
  }

  function isOwnUiEvent(e) {
    if (typeof state.isFromOwnUI === "function") {
      try {
        if (state.isFromOwnUI(e)) return true;
      } catch {
        // Ignore.
      }
    }
    return false;
  }

  const BLOCKED_EVENTS = [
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
    "touchcancel",
  ];

  function handlePointerEvent(e) {
    if (e.type === "contextmenu" && !isPickerActive()) {
      const path = e.composedPath ? e.composedPath() : [];
      const rawTarget = path.length > 0 ? path[0] : e.target;
      state.lastContextTarget = rawTarget || null;
      state.lastContextX = typeof e.clientX === "number" ? e.clientX : 0;
      state.lastContextY = typeof e.clientY === "number" ? e.clientY : 0;
      state.lastContextTime = Date.now();
      return;
    }

    if (!isPickerActive()) return;
    if (isOwnUiEvent(e)) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    if (e.type === "click" && typeof state.onClick === "function") {
      try {
        state.onClick(e);
      } catch {
        // Keep event blocked even if handler throws.
      }
    }
  }

  function handleMouseMove(e) {
    if (!isPickerActive()) return;
    if (isOwnUiEvent(e)) return;
    if (typeof state.onMouseMove === "function") {
      try {
        state.onMouseMove(e);
      } catch {
        // Ignore.
      }
    }
  }

  function handleKeyDown(e) {
    if (!isPickerActive()) return;
    if (typeof state.onKeyDown === "function") {
      try {
        state.onKeyDown(e);
      } catch {
        // Ignore.
      }
    }
  }

  for (const type of BLOCKED_EVENTS) {
    window.addEventListener(type, handlePointerEvent, { capture: true, passive: false });
  }
  window.addEventListener("mousemove", handleMouseMove, { capture: true, passive: true });
  window.addEventListener("keydown", handleKeyDown, { capture: true });
})();
