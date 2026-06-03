// background.js (ES module service worker)
// Handles handoff: opens the target tab, waits for it to load, then injects
// paste.js ONE TIME via chrome.scripting.executeScript — NOT as an always-on
// content script. This avoids security tools flagging us for injecting into
// every ChatGPT/Gemini/Grok page load.

const TARGETS = {
  chatgpt: "https://chatgpt.com/",
  gemini: "https://gemini.google.com/app",
  grok: "https://grok.com/",
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "handoff") {
    const url = TARGETS[msg.target];
    if (!url) {
      sendResponse({ ok: false, error: "unknown target" });
      return;
    }
    chrome.tabs.create({ url }, (tab) => {
      if (chrome.runtime.lastError) return;
      const tabId = tab.id;
      // Stash the text, then inject paste.js once the tab finishes loading.
      chrome.storage.local.set({ ["handoff_" + tabId]: msg.text }, () => {
        if (chrome.runtime.lastError) return;
        injectWhenReady(tabId);
      });
    });
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === "get_handoff") {
    const key = "handoff_" + (sender.tab?.id ?? "");
    chrome.storage.local.get(key, (res) => {
      if (chrome.runtime.lastError) {
        sendResponse(null);
        return;
      }
      sendResponse(res[key] || null);
      chrome.storage.local.remove(key);
    });
    return true; // async sendResponse
  }
});

// Wait for the tab to finish loading, then inject paste.js exactly once.
function injectWhenReady(tabId) {
  function onUpdated(id, info) {
    if (id !== tabId || info.status !== "complete") return;
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.scripting.executeScript(
      { target: { tabId }, files: ["paste.js"] },
      () => { void chrome.runtime.lastError; } // swallow if tab closed
    );
  }
  chrome.tabs.onUpdated.addListener(onUpdated);
}

// Periodic poll trigger for the content script on Claude tabs.
function ensureAlarm() {
  chrome.alarms.get("relay-poll", (existing) => {
    if (chrome.runtime.lastError) return;
    if (!existing) chrome.alarms.create("relay-poll", { periodInMinutes: 1 });
  });
}
chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "relay-poll") return;
  chrome.tabs.query({ url: "https://claude.ai/*" }, (tabs) => {
    if (chrome.runtime.lastError || !tabs) return;
    for (const t of tabs) {
      try {
        chrome.tabs.sendMessage(t.id, { type: "relay-poll" }, () => {
          void chrome.runtime.lastError;
        });
      } catch (_) {}
    }
  });
});
