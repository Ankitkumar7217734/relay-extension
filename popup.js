// popup.js
function levelFor(pct) {
  if (pct >= 90) return "critical";
  if (pct >= 70) return "high";
  if (pct >= 40) return "mid";
  return "low";
}

function applyLevel(valEl, fillEl, pct) {
  const lvl = levelFor(pct);
  valEl.setAttribute("data-level", lvl);
  fillEl.setAttribute("data-level", lvl);
  valEl.textContent = pct + "%";
  fillEl.style.width = pct + "%";
}

chrome.storage.local.get("lastSnapshot", (res) => {
  const s = res.lastSnapshot;
  if (s) {
    if (s.usagePct != null) {
      applyLevel(
        document.getElementById("sess-val"),
        document.getElementById("sess-fill"),
        s.usagePct
      );
    }
    if (s.weeklyPct != null) {
      applyLevel(
        document.getElementById("wk-val"),
        document.getElementById("wk-fill"),
        s.weeklyPct
      );
    }
    document.getElementById("model-val").textContent = s.model || "—";
    if (s.resetAt) {
      const ms = s.resetAt - Date.now();
      document.getElementById("reset").textContent =
        ms > 0
          ? "resets " +
            (() => {
              const h = Math.floor(ms / 3600000);
              const m = Math.floor((ms % 3600000) / 60000);
              return h > 0 ? `${h}h ${m}m` : `${m}m`;
            })()
          : "resets now";
    }
    document.getElementById("src").textContent =
      "source: " + (s.rawEndpoint || "—");
  }
});

// ---- Handoff buttons ----
const toast = document.getElementById("toast");
function showToast(text) {
  toast.textContent = text;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 2500);
}

function activeClaudeTab() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const t = tabs[0];
      if (t && t.url && t.url.startsWith("https://claude.ai/")) resolve(t);
      else resolve(null);
    });
  });
}

document.querySelectorAll(".ho-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const target = btn.dataset.target;
    const tab = await activeClaudeTab();
    if (!tab) {
      showToast("Open claude.ai in this tab first.");
      return;
    }
    chrome.tabs.sendMessage(
      tab.id,
      { type: "do_handoff", target },
      () => {
        const err = chrome.runtime.lastError;
        if (err) showToast("Could not reach the page. Reload claude.ai?");
        else {
          showToast("Opening " + target + "…");
          setTimeout(() => window.close(), 500);
        }
      }
    );
  });
});
