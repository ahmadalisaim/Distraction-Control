// Distraction Control — Popup Controller (MV3 CSP compliant)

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

const els = {
  hostnameBadge: document.getElementById("hostnameBadge"),
  statusPill: document.getElementById("statusPill"),
  statusText: document.getElementById("statusText"),
  unsupportedBanner: document.getElementById("unsupportedBanner"),
  togglePickerBtn: document.getElementById("togglePickerBtn"),
  togglePickerLabel: document.getElementById("togglePickerLabel"),
  showAllBtn: document.getElementById("showAllBtn"),
  totalHiddenCount: document.getElementById("totalHiddenCount"),
  autoHideGlobalToggle: document.getElementById("autoHideGlobalToggle"),
  autoHideDetailsWrap: document.getElementById("autoHideDetailsWrap"),
  siteToggleRow: document.getElementById("siteToggleRow"),
  siteToggleHost: document.getElementById("siteToggleHost"),
  autoHideSiteToggle: document.getElementById("autoHideSiteToggle"),
  catCookies: document.getElementById("catCookies"),
  preferRejectRow: document.getElementById("preferRejectRow"),
  preferRejectCookies: document.getElementById("preferRejectCookies"),
  catModals: document.getElementById("catModals"),
  catPromos: document.getElementById("catPromos"),
  catWidgets: document.getElementById("catWidgets"),
  catRedirects: document.getElementById("catRedirects"),
  countCookies: document.getElementById("countCookies"),
  countModals: document.getElementById("countModals"),
  countPromos: document.getElementById("countPromos"),
  countWidgets: document.getElementById("countWidgets"),
  countRedirects: document.getElementById("countRedirects"),
  hiddenListSection: document.getElementById("hiddenListSection"),
  hiddenListCount: document.getElementById("hiddenListCount"),
  emptyState: document.getElementById("emptyState"),
  hiddenGroups: document.getElementById("hiddenGroups"),
  autoGroup: document.getElementById("autoGroup"),
  autoGroupCount: document.getElementById("autoGroupCount"),
  autoHiddenList: document.getElementById("autoHiddenList"),
  manualGroup: document.getElementById("manualGroup"),
  manualGroupCount: document.getElementById("manualGroupCount"),
  manualHiddenList: document.getElementById("manualHiddenList"),
};

let activeTabId = null;
let currentHostname = "";
let isSupportedPage = false;
let currentSettings = structuredClone(DEFAULT_SETTINGS);
let pageState = {
  pickerActive: false,
  manualRules: [],
  autoHiddenCount: 0,
  autoHiddenBreakdown: { cookies: 0, modals: 0, widgets: 0, promos: 0 },
  blockedRedirectsCount: 0,
};

function normalizeSettings(raw) {
  return {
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
}

function isInjectableUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.hostname === "chromewebstore.google.com") return false;
    if (parsed.hostname === "chrome.google.com" && parsed.pathname.startsWith("/webstore")) return false;
    return true;
  } catch {
    return false;
  }
}

async function ensureContentScript(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: "PING" });
    if (res && res.ok) return true;
  } catch {
    // Needs injection.
  }

  try {
    const res = await chrome.runtime.sendMessage({ type: "ENSURE_CONTENT_SCRIPT", tabId });
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}

async function sendToTab(message) {
  if (!activeTabId || !isSupportedPage) return null;
  try {
    return await chrome.tabs.sendMessage(activeTabId, message);
  } catch {
    return null;
  }
}

async function saveSettings() {
  await chrome.storage.local.set({ settings: currentSettings });
}

function setCountPill(el, count) {
  const n = Number(count) || 0;
  el.hidden = n <= 0;
  if (n > 0) el.textContent = String(n);
}

function renderStatusPill() {
  if (!isSupportedPage) {
    els.statusPill.hidden = true;
    return;
  }

  els.statusPill.hidden = false;
  els.statusPill.classList.remove("is-active", "is-paused");

  if (!currentSettings.autoHideEnabled) {
    els.statusText.textContent = "Off";
    return;
  }

  const pausedOnSite = Boolean(currentHostname && currentSettings.disabledAutoHideSites[currentHostname]);
  if (pausedOnSite) {
    els.statusPill.classList.add("is-paused");
    els.statusText.textContent = "Paused";
  } else {
    els.statusPill.classList.add("is-active");
    els.statusText.textContent = "Active";
  }
}

function renderHiddenList() {
  const manualRules = Array.isArray(pageState.manualRules) ? pageState.manualRules : [];
  const autoCount = Number(pageState.autoHiddenCount) || 0;
  const blockedCount = Number(pageState.blockedRedirectsCount) || 0;
  const restorableCount = manualRules.length + autoCount;
  const autoAndBlockedCount = autoCount + blockedCount;
  const totalCount = restorableCount + blockedCount;

  const b = pageState.autoHiddenBreakdown || {};
  setCountPill(els.countCookies, b.cookies);
  setCountPill(els.countModals, b.modals);
  setCountPill(els.countPromos, b.promos);
  setCountPill(els.countWidgets, b.widgets);
  setCountPill(els.countRedirects, blockedCount);

  els.totalHiddenCount.textContent = String(restorableCount);
  els.showAllBtn.hidden = !isSupportedPage || restorableCount === 0;
  els.hiddenListSection.hidden = !isSupportedPage;
  els.hiddenListCount.textContent = String(totalCount);

  if (!isSupportedPage || totalCount === 0) {
    els.emptyState.hidden = false;
    els.hiddenGroups.hidden = true;
    els.autoHiddenList.textContent = "";
    els.manualHiddenList.textContent = "";
    return;
  }

  els.emptyState.hidden = true;
  els.hiddenGroups.hidden = false;

  // Auto-hidden & blocked group
  els.autoHiddenList.textContent = "";
  if (autoAndBlockedCount > 0) {
    els.autoGroup.hidden = false;
    els.autoGroupCount.textContent = String(autoAndBlockedCount);

    if (autoCount > 0) {
      const row = document.createElement("div");
      row.className = "hidden-item";

      const info = document.createElement("div");
      info.style.minWidth = "0";

      const label = document.createElement("div");
      label.className = "hidden-item-label";
      label.textContent = `Auto-hidden items (${autoCount})`;

      const parts = [];
      if (b.cookies > 0) parts.push(`${b.cookies} cookie`);
      if (b.modals > 0) parts.push(`${b.modals} modal`);
      if (b.promos > 0) parts.push(`${b.promos} promo`);
      if (b.widgets > 0) parts.push(`${b.widgets} widget`);
      if (parts.length > 0) {
        const sub = document.createElement("div");
        sub.className = "hidden-item-sub";
        sub.textContent = parts.join(" · ");
        info.append(label, sub);
      } else {
        info.append(label);
      }

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "restore-btn";
      btn.textContent = "Restore";
      btn.addEventListener("click", async () => {
        row.classList.add("is-removing");
        await sendToTab({ type: "RESTORE_AUTO_HIDDEN" });
        setTimeout(refreshPageState, 140);
      });

      row.append(info, btn);
      els.autoHiddenList.appendChild(row);
    }

    if (blockedCount > 0) {
      const row = document.createElement("div");
      row.className = "hidden-item";

      const label = document.createElement("div");
      label.className = "hidden-item-label";
      label.textContent = `Blocked ad redirects (${blockedCount})`;

      row.appendChild(label);
      els.autoHiddenList.appendChild(row);
    }
  } else {
    els.autoGroup.hidden = true;
  }

  // Manually hidden group
  els.manualHiddenList.textContent = "";
  if (manualRules.length > 0) {
    els.manualGroup.hidden = false;
    els.manualGroupCount.textContent = String(manualRules.length);

    for (const rule of manualRules) {
      const row = document.createElement("div");
      row.className = "hidden-item";

      const label = document.createElement("div");
      label.className = "hidden-item-label";
      label.textContent = rule.label || rule.selector;
      label.title = rule.selector;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "restore-btn";
      btn.textContent = "×";
      btn.title = "Restore this item";
      btn.setAttribute("aria-label", `Restore ${rule.label || rule.selector}`);
      btn.addEventListener("click", async () => {
        row.classList.add("is-removing");
        await sendToTab({ type: "REMOVE_RULE", selector: rule.selector });
        setTimeout(refreshPageState, 140);
      });

      row.append(label, btn);
      els.manualHiddenList.appendChild(row);
    }
  } else {
    els.manualGroup.hidden = true;
  }
}

function render() {
  if (isSupportedPage) {
    els.hostnameBadge.textContent = currentHostname || "Active page";
    els.unsupportedBanner.hidden = true;
    els.togglePickerBtn.disabled = false;
    els.togglePickerBtn.classList.toggle("is-active", pageState.pickerActive);
    els.togglePickerLabel.textContent = pageState.pickerActive ? "Done Hiding" : "Hide Distracting Items";
  } else {
    els.hostnameBadge.textContent = "Browser page";
    els.unsupportedBanner.hidden = false;
    els.togglePickerBtn.disabled = true;
    els.togglePickerBtn.classList.remove("is-active");
    els.togglePickerLabel.textContent = "Hide Distracting Items";
  }

  renderStatusPill();

  els.autoHideGlobalToggle.checked = currentSettings.autoHideEnabled;
  els.autoHideDetailsWrap.classList.toggle("is-open", currentSettings.autoHideEnabled);

  if (isSupportedPage && currentHostname) {
    els.siteToggleRow.hidden = false;
    els.siteToggleHost.textContent = currentHostname;
    els.autoHideSiteToggle.checked = !currentSettings.disabledAutoHideSites[currentHostname];
  } else {
    els.siteToggleRow.hidden = true;
  }

  els.catCookies.checked = currentSettings.categories.cookies;
  els.preferRejectCookies.checked = currentSettings.preferRejectCookies;
  els.preferRejectRow.hidden = !currentSettings.categories.cookies;
  els.catModals.checked = currentSettings.categories.modals;
  els.catPromos.checked = currentSettings.categories.promos;
  els.catWidgets.checked = currentSettings.categories.widgets;
  els.catRedirects.checked = currentSettings.categories.redirects;

  renderHiddenList();
}

async function refreshPageState() {
  if (!activeTabId || !isSupportedPage) {
    render();
    return;
  }
  const state = await sendToTab({ type: "GET_STATE" });
  if (state) {
    currentHostname = state.hostname || currentHostname;
    pageState = {
      pickerActive: Boolean(state.pickerActive),
      manualRules: Array.isArray(state.manualRules) ? state.manualRules : [],
      autoHiddenCount: Number(state.autoHiddenCount) || 0,
      autoHiddenBreakdown: state.autoHiddenBreakdown || { cookies: 0, modals: 0, widgets: 0, promos: 0 },
      blockedRedirectsCount: Number(state.blockedRedirectsCount) || 0,
    };
  }
  render();
}

function bindEvents() {
  els.togglePickerBtn.addEventListener("click", async () => {
    if (!isSupportedPage) return;
    const res = await sendToTab({ type: "TOGGLE_PICKER" });
    if (res && res.pickerActive) {
      window.close();
      return;
    }
    await refreshPageState();
  });

  els.showAllBtn.addEventListener("click", async () => {
    if (!isSupportedPage) return;
    await sendToTab({ type: "SHOW_ALL_HIDDEN" });
    await refreshPageState();
  });

  els.autoHideGlobalToggle.addEventListener("change", async () => {
    currentSettings.autoHideEnabled = els.autoHideGlobalToggle.checked;
    await saveSettings();
    render();
    setTimeout(refreshPageState, 180);
  });

  els.autoHideSiteToggle.addEventListener("change", async () => {
    if (!currentHostname) return;
    if (els.autoHideSiteToggle.checked) {
      delete currentSettings.disabledAutoHideSites[currentHostname];
    } else {
      currentSettings.disabledAutoHideSites[currentHostname] = true;
    }
    await saveSettings();
    renderStatusPill();
    setTimeout(refreshPageState, 180);
  });

  els.preferRejectCookies.addEventListener("change", async () => {
    currentSettings.preferRejectCookies = els.preferRejectCookies.checked;
    await saveSettings();
    setTimeout(refreshPageState, 220);
  });

  const onCategoryChange = async () => {
    currentSettings.categories = {
      cookies: els.catCookies.checked,
      modals: els.catModals.checked,
      widgets: els.catWidgets.checked,
      promos: els.catPromos.checked,
      redirects: els.catRedirects.checked,
    };
    els.preferRejectRow.hidden = !currentSettings.categories.cookies;
    await saveSettings();
    setTimeout(refreshPageState, 180);
  };

  els.catCookies.addEventListener("change", onCategoryChange);
  els.catModals.addEventListener("change", onCategoryChange);
  els.catPromos.addEventListener("change", onCategoryChange);
  els.catWidgets.addEventListener("change", onCategoryChange);
  els.catRedirects.addEventListener("change", onCategoryChange);
}

async function init() {
  bindEvents();

  const stored = await chrome.storage.local.get(["settings"]);
  currentSettings = normalizeSettings(stored.settings);

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id && isInjectableUrl(tab.url)) {
    activeTabId = tab.id;
    currentHostname = new URL(tab.url).hostname;
    isSupportedPage = await ensureContentScript(activeTabId);
  } else {
    isSupportedPage = false;
  }

  await refreshPageState();
}

init();
