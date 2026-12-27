# Distraction Control

**Website:** [ahmadalisaim.github.io/Distraction-Control](https://ahmadalisaim.github.io/Distraction-Control/)

A Manifest V3 Chrome extension inspired by iOS Safari's **Hide Distracting Items** feature. Hide distracting popups, cookie banners, sidebars, or any element on a page by clicking it—or enable **Auto-Hide Popups** to dismiss common overlays automatically.

## Features

- **Click-to-Hide Picker Mode** (Safari-style):
  - Hover over any element to highlight it.
  - Click an item to lock selection, then click **Hide** to vanish it with a smooth particle dissolve animation.
  - **Parent ↑** button (or `ArrowUp` key) expands selection to the parent container.
  - **Shift+Click** hides an element immediately without confirmation.
  - **Right-click → Hide this element** hides any page element (or iframe) directly from Chrome's context menu with an instant **Undo** toast.
  - **Undo** button (or `Ctrl+Z` / `Cmd+Z`) brings back the last hidden item.
  - Hidden elements persist per site across reloads and apply at `document_start` with zero flash.
  - Keyboard shortcut: `Alt+Shift+H` to toggle picker mode anytime (`Esc` to cancel/exit).
- **Auto-Hide Popups Mode**:
  - Optional global toggle to automatically hide common overlays as they appear (including dynamically injected popups, fake browser dialogs, and popups appended outside `<body>`).
  - Independent category toggles:
    - Cookie banners (OneTrust, Cookiebot, Quantcast, Didomi, Osano, Klaro, and common cookie-banner patterns)
    - Newsletter & modal popups (plus full-screen darkened backdrops and high-z-index `srcdoc` fake-prompt modals)
    - Chat widgets (Intercom, Drift, HubSpot, Crisp, Zendesk, Tidio, Freshchat)
    - **Block ad redirects (new tabs)** — blocks popunder/new-tab ad redirects triggered by `window.open` or hidden/synthetic `_blank` anchor clicks
  - Per-site enable/disable switch so you can turn Auto-Hide off on specific websites.
  - Automatic scroll-lock recovery when hiding modals that freeze page scrolling.
- **Easy Restore**:
  - Restore individual hidden items with `×`, restore only auto-hidden items, or click **Show Hidden Items** to restore everything on the current site.

## Install in Chrome (Developer Mode)

1. Open Chrome and navigate to `chrome://extensions`.
2. Toggle **Developer mode** on (top-right corner).
3. Click **Load unpacked**.
4. Select this folder (`c:\Users\Ahmad\Downloads\Hide popups`).
5. Click the **Distraction Control** icon in the toolbar (pin it for quick access).

## Files

- `manifest.json` — Extension manifest (Manifest V3)
- `background.js` — Service worker for keyboard shortcut, right-click context menu, content script injection, and tab badge updates
- `picker_guard.js` — Early (`document_start`) capture-phase event interceptor that blocks page/ad click listeners during picker mode and tracks context-menu targets
- `frame_sync.js` — Early (`document_start`) sync script that applies saved manual hide rules before first paint and neutralizes click-hijack overlays across frames
- `redirect_guard.js` — Early (`document_start`, `MAIN` world) guard wrapping `window.open` and synthetic `HTMLAnchorElement.prototype.click` to block popunder/new-tab redirects
- `content.js` — Shadow DOM picker overlay (with full-screen shield), particle dissolve animation, selector generator, persistent CSS hiding, Undo toast, and Auto-Hide engine
- `popup.html`, `popup.css`, `popup.js` — Extension popup UI
- `icons/` — Extension icons (`icon16.png`, `icon48.png`, `icon128.png`)
