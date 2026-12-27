// Distraction Control — Background Service Worker (Manifest V3)

const BADGE_COLOR = "#0A84FF";
const AD_RULESET_ID = "ad_rules";
const CONTEXT_MENU_HIDE_ID = "dc-hide-element";

function setupContextMenus() {
  if (!chrome.contextMenus || !chrome.contextMenus.create) return;
  try {
    chrome.contextMenus.removeAll(() => {
      void chrome.runtime.lastError;
      chrome.contextMenus.create(
        {
          id: CONTEXT_MENU_HIDE_ID,
          title: "Hide this element",
          contexts: ["all"],
          documentUrlPatterns: ["http://*/*", "https://*/*"],
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    });
  } catch {
    // Ignore context menu registration errors.
  }
}

async function syncAdRuleset() {
  if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateEnabledRulesets) {
    return;
  }
  try {
    const data = await chrome.storage.local.get(["settings"]);
    const s = data && data.settings ? data.settings : null;
    const enable = Boolean(s && s.autoHideEnabled && (!s.categories || s.categories.redirects !== false));
    await chrome.declarativeNetRequest.updateEnabledRulesets(
      enable ? { enableRulesetIds: [AD_RULESET_ID] } : { disableRulesetIds: [AD_RULESET_ID] }
    );
  } catch {
    // Ignore DNR toggle errors.
  }
}

chrome.runtime.onInstalled.addListener(() => {
  syncAdRuleset();
  setupContextMenus();
});

chrome.runtime.onStartup.addListener(() => {
  syncAdRuleset();
  setupContextMenus();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.settings) {
    syncAdRuleset();
  }
});

syncAdRuleset();

function isInjectableUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname;
    if (host === "chromewebstore.google.com" || host === "chrome.google.com") {
      if (parsed.pathname.startsWith("/webstore")) return false;
      if (host === "chromewebstore.google.com") return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function ensureContentScript(tabId) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: "PING" });
    if (response && response.ok) {
      return true;
    }
  } catch {
    // Content script not yet injected on this tab.
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });
    return true;
  } catch {
    return false;
  }
}

function updateBadge(tabId, count) {
  if (typeof tabId !== "number" || tabId < 0) return;
  const text = count > 0 ? (count > 99 ? "99+" : String(count)) : "";
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  if (text) {
    chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR }).catch(() => {});
    if (chrome.action.setBadgeTextColor) {
      chrome.action.setBadgeTextColor({ tabId, color: "#FFFFFF" }).catch(() => {});
    }
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id || !isInjectableUrl(tab.url)) {
    try {
      await chrome.windows.create({
        url: chrome.runtime.getURL("popup.html"),
        type: "popup",
        width: 356,
        height: 540,
      });
    } catch {
      // Fallback ignored.
    }
    return;
  }

  try {
    const ready = await ensureContentScript(tab.id);
    if (!ready) return;
    await chrome.tabs.sendMessage(tab.id, { type: "TOGGLE_PANEL" });
  } catch {
    // Tab closed or restricted.
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-picker") return;

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || !isInjectableUrl(tab.url)) return;

    const ready = await ensureContentScript(tab.id);
    if (!ready) return;

    await chrome.tabs.sendMessage(tab.id, { type: "TOGGLE_PICKER" });
  } catch {
    // Tab closed or restricted.
  }
});

if (chrome.contextMenus && chrome.contextMenus.onClicked) {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (!info || info.menuItemId !== CONTEXT_MENU_HIDE_ID) return;
    if (!tab || !tab.id || !isInjectableUrl(tab.url)) return;

    try {
      const ready = await ensureContentScript(tab.id);
      if (!ready) return;

      await chrome.tabs.sendMessage(
        tab.id,
        {
          type: "HIDE_CONTEXT_TARGET",
          frameId: typeof info.frameId === "number" ? info.frameId : 0,
          frameUrl: info.frameUrl || "",
          srcUrl: info.srcUrl || "",
          linkUrl: info.linkUrl || "",
        },
        { frameId: 0 }
      );
    } catch {
      // Tab closed or restricted.
    }
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === "UPDATE_BADGE") {
    const tabId = sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : message.tabId;
    const count = Number(message.count) || 0;
    updateBadge(tabId, count);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "GET_TOP_HOST") {
    let hostname = "";
    try {
      if (sender.tab && sender.tab.url) {
        hostname = new URL(sender.tab.url).hostname;
      }
    } catch {
      hostname = "";
    }
    sendResponse({ hostname });
    return false;
  }

  if (message.type === "FRAME_REDIRECT_BLOCKED") {
    const tabId = sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;
    if (tabId !== null) {
      chrome.tabs
        .sendMessage(tabId, { type: "FRAME_REDIRECT_BLOCKED", detail: message.detail || null }, { frameId: 0 })
        .catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "ENSURE_CONTENT_SCRIPT") {
    const tabId = message.tabId;
    if (typeof tabId !== "number") {
      sendResponse({ ok: false });
      return false;
    }
    ensureContentScript(tabId)
      .then((ok) => sendResponse({ ok }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  return false;
});
