// content.js
// ISOLATED world. Polls Claude's own API for real usage numbers using the
// user's session cookies. No fetch interception, no token estimation.
// If Claude's usage endpoints change shape, this file is the only thing to tune.

const TAG = "[Relay]";
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const POLL_MS = 30_000;

// ---- Context-alive guard ----
// When the extension is reloaded, the old content script becomes an orphan.
// Every chrome.* call from it throws "Extension context invalidated."
// We detect this and shut everything down cleanly.
let _dead = false;
let _renderInterval, _pollInterval;

function isDead() {
  if (_dead) return true;
  try {
    void chrome.runtime.id;
    if (!chrome.runtime.id) throw 0;
    return false;
  } catch (_) {
    selfDestruct();
    return true;
  }
}

function selfDestruct() {
  _dead = true;
  clearInterval(_renderInterval);
  clearInterval(_pollInterval);
  if (observer) observer.disconnect();
  const bar = document.getElementById("cm-bar");
  if (bar) bar.remove();
  const status = document.getElementById("cm-status");
  if (status) status.remove();
  const suggest = document.getElementById("cm-suggest");
  if (suggest) suggest.remove();
  console.debug(TAG, "extension context invalidated — self-destructed");
}

const state = {
  orgId: null,
  usagePct: null,        // session %
  weeklyPct: null,
  resetAt: null,         // 5h reset (ms epoch)
  weeklyResetAt: null,
  msgsLeft: null,
  model: "sonnet",
  label: "relay",
  rawEndpoint: null,
  lastPolledAt: null,
  menuOpen: false,
  suggested: false,        // proactive nudge already shown this cycle
  suggestionDismissedAt: 0,
};

// Threshold at which we proactively suggest a handoff.
const SUGGEST_THRESHOLD = 80;
// Reset the "we've suggested" flag once the user drops back below this.
const SUGGEST_RESET_BELOW = 50;
// Don't re-suggest within this many ms of a dismissal, even if usage climbs again.
const SUGGEST_COOLDOWN_MS = 30 * 60 * 1000;

// ---- Polling ----
async function jget(url) {
  try {
    // mode: "cors" + credentials: "include" prevents Chrome from logging
    // opaque-redirect noise for endpoints that 401/redirect to login.
    const res = await fetch(url, {
      credentials: "include",
      headers: { Accept: "application/json" },
      mode: "cors",
    });
    if (!res.ok) return null;
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("application/json")) return null;
    return await res.json();
  } catch (_) {
    return null;
  }
}

async function discoverOrgId() {
  if (state.orgId) return state.orgId;
  const orgs = await jget("/api/organizations");
  if (Array.isArray(orgs) && orgs.length > 0) {
    state.orgId = orgs[0].uuid || orgs[0].id;
    console.debug(TAG, "org id:", state.orgId);
  }
  return state.orgId;
}

function candidateUsageUrls(orgId) {
  return [
    `/api/organizations/${orgId}/usage`,
    `/api/organizations/${orgId}/rate_limits`,
    `/api/organizations/${orgId}/rate_limit`,
    `/api/organizations/${orgId}/usage_limits`,
    `/api/organizations/${orgId}/quota`,
    `/api/organizations/${orgId}/messaging_limits`,
    `/api/organizations/${orgId}/account`,
    `/api/organizations/${orgId}/billing_information`,
    `/api/bootstrap/${orgId}`,
    `/api/account/usage`,
    `/api/account`,
    `/api/usage`,
  ];
}

// Tries to pull the session/weekly figures out of whatever shape we got back.
function extract(data) {
  if (!data || typeof data !== "object") return null;
  const flat = flatten(data);
  const out = {};

  // Session (5h)
  const sess = pickFirst(flat, [
    /five.?hour.*(util|used|percent|consumed)/i,
    /session.*(util|used|percent|consumed)/i,
    /current.*(util|used|percent|consumed)/i,
    /^utilization$/i,
    /short.*(util|used|percent)/i,
  ]);
  if (sess) out.usagePct = toPct(sess);

  // Weekly (7d)
  const wk = pickFirst(flat, [
    /seven.?day.*(util|used|percent|consumed)/i,
    /weekly.*(util|used|percent|consumed)/i,
    /week.*(util|used|percent|consumed)/i,
    /long.*(util|used|percent)/i,
  ]);
  if (wk) out.weeklyPct = toPct(wk);

  // Reset times
  const reset5 = pickFirst(flat, [
    /five.?hour.*reset/i,
    /session.*reset/i,
    /reset.*(at|time)/i,
    /resets?_at/i,
  ]);
  if (reset5) out.resetAt = toTs(reset5);

  const resetW = pickFirst(flat, [
    /seven.?day.*reset/i,
    /weekly.*reset/i,
    /week.*reset/i,
  ]);
  if (resetW) out.weeklyResetAt = toTs(resetW);

  // Messages left
  const msgs = pickFirst(flat, [
    /messages?_(left|remaining)/i,
    /remaining.*messages?/i,
  ]);
  if (msgs && typeof msgs === "number") out.msgsLeft = msgs;

  // Model
  const model = pickFirst(flat, [
    /current.*model/i,
    /^model$/i,
    /selected.*model/i,
  ]);
  if (typeof model === "string") out.model = normalizeModel(model);

  return Object.keys(out).length ? out : null;
}

function flatten(obj, prefix = "", out = {}) {
  if (obj == null) return out;
  if (typeof obj !== "object") {
    out[prefix] = obj;
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}

function pickFirst(flat, patterns) {
  for (const [k, v] of Object.entries(flat)) {
    for (const p of patterns) {
      if (p.test(k)) return v;
    }
  }
  return null;
}

function toPct(v) {
  if (typeof v === "number") return Math.round(v <= 1 ? v * 100 : v);
  return null;
}
function toTs(v) {
  if (typeof v === "number") return v > 1e12 ? v : v * 1000;
  if (typeof v === "string") {
    const ms = new Date(v).getTime();
    return isNaN(ms) ? null : ms;
  }
  return null;
}

let pollBackoffUntil = 0;       // skip polling until this timestamp
let pollBackoffMs = 30_000;     // grows on consecutive empty cycles

async function poll() {
  if (isDead()) return;
  // Back off after repeated failures so we stop spamming 404s.
  if (Date.now() < pollBackoffUntil) return;

  const orgId = await discoverOrgId();
  if (!orgId) {
    console.debug(TAG, "no org id available — user not logged in?");
    backOff();
    return;
  }

  // Fast path: we already discovered the working endpoint — just hit it.
  if (state.rawEndpoint) {
    const data = await jget(state.rawEndpoint);
    if (data) {
      const got = extract(data);
      if (got) {
        applyUsage(state.rawEndpoint, got);
        return;
      }
    }
    // The known endpoint stopped working; fall through to re-discover.
    state.rawEndpoint = null;
  }

  // Discovery: try each candidate once. First match wins.
  for (const url of candidateUsageUrls(orgId)) {
    const data = await jget(url);
    if (!data) continue;
    const got = extract(data);
    if (got) {
      applyUsage(url, got);
      chrome.storage.local.set({ relayEndpoint: url }).catch?.(() => {});
      return;
    }
  }
  // Nothing matched. Back off so we don't keep spamming 404s every 30s.
  backOff();
  render();
}

function applyUsage(url, got) {
  if (isDead()) return;
  state.rawEndpoint = url;
  state.lastPolledAt = Date.now();
  Object.assign(state, got);
  pollBackoffMs = 30_000; // reset on success
  pollBackoffUntil = 0;
  console.debug(TAG, "usage from", url, got);
  try {
    chrome.storage.local.set({
      lastSnapshot: { ...state, ts: state.lastPolledAt },
    });
  } catch (_) { selfDestruct(); return; }
  render();
  if (typeof maybeSuggestHandoff === "function") maybeSuggestHandoff();
}

function backOff() {
  pollBackoffUntil = Date.now() + pollBackoffMs;
  pollBackoffMs = Math.min(pollBackoffMs * 2, 10 * 60_000); // cap at 10 min
}

// ---- Helpers ----
function normalizeModel(s) {
  const t = String(s || "").toLowerCase();
  if (t.includes("opus")) return "opus";
  if (t.includes("sonnet")) return "sonnet";
  if (t.includes("haiku")) return "haiku";
  return "claude";
}

function detectModelFromDom() {
  const candidates = document.querySelectorAll(
    'button[data-testid*="model"], [data-testid*="model-selector"], button[aria-haspopup="menu"], button[aria-haspopup="listbox"]'
  );
  for (const el of candidates) {
    const t = el.innerText || "";
    if (/opus|sonnet|haiku/i.test(t)) return normalizeModel(t);
  }
  return state.model;
}

// Map a 0-100 percentage to a discrete "health" level used by the CSS.
function levelFor(pct) {
  if (pct >= 90) return "critical";
  if (pct >= 70) return "high";
  if (pct >= 40) return "mid";
  return "low";
}

function countdown(ts) {
  if (!ts) return null;
  const ms = ts - Date.now();
  if (ms <= 0) return "now";
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}
function weekdayShort(ts) {
  if (!ts) return null;
  const d = new Date(ts);
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()];
  const hh = d.getHours();
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${day} ${hh}:${mm}`;
}

// ---- Composer anchoring ----
function findComposerCard() {
  const editor = document.querySelector(
    'div[contenteditable="true"][role="textbox"], div[contenteditable="true"].ProseMirror, div[contenteditable="true"]'
  );
  if (!editor) return null;
  let node = editor;
  for (let i = 0; i < 10 && node && node.parentElement; i++) {
    node = node.parentElement;
    const cs = getComputedStyle(node);
    if (
      (cs.borderRadius && parseFloat(cs.borderRadius) >= 8) ||
      node.getAttribute("aria-label")?.toLowerCase().includes("write")
    ) {
      return node;
    }
  }
  return editor.parentElement;
}

function ensureBar() {
  let bar = document.getElementById("cm-bar");
  const card = findComposerCard();
  if (!card) {
    if (bar) bar.remove();
    return null;
  }
  if (bar && bar.parentElement !== card) {
    bar.remove();
    bar = null;
  }
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "cm-bar";
    card.appendChild(bar);
    injectStyles();
  }
  return bar;
}

// ---- Render ----
// Two-phase rendering so the 1-second tick doesn't replay menu animations or
// re-create DOM nodes (which was causing the flicker):
//   buildBar(bar)  — runs once, creates structure, wires handlers, caches refs.
//   updateBar()    — runs every tick, only mutates text/attrs/style in place.

let dom = null; // cached element references for in-place updates

function buildBar(bar) {
  bar.innerHTML = `
    <div class="cm-row cm-row-stats">
      <span class="cm-dot" data-ref="dot"></span>
      <span class="cm-label" data-ref="label">${state.label}</span>
      <span class="cm-sep">·</span>
      <span class="cm-section">SESSION</span>
      <span class="cm-pct" data-ref="pct">—</span>
      <span class="cm-track" data-ref="track">
        <span class="cm-fill" data-ref="fill" style="width:0%"></span>
        <span class="cm-shimmer"></span>
      </span>
      <span class="cm-msgs" data-ref="msgs">— msgs</span>
      <span class="cm-chip" data-ref="model">—</span>
      <span class="cm-sep">·</span>
      <span class="cm-meta cm-wk">
        <span class="cm-dot cm-dot-sm" data-ref="wkDot"></span>
        wk
        <span class="cm-mini-track">
          <span class="cm-mini-fill" data-ref="wkFill" style="width:0%"></span>
        </span>
        <span class="cm-wk-pct" data-ref="wkPct">—</span>
      </span>
    </div>
    <div class="cm-row cm-row-bottom">
      <span class="cm-bottom-times">
        <span class="cm-meta cm-time-label">resets</span>
        <span class="cm-meta" data-ref="reset">—</span>
        <span class="cm-sep">·</span>
        <span class="cm-meta cm-time-label">wk resets</span>
        <span class="cm-meta" data-ref="wkReset">—</span>
      </span>
      <button class="cm-handoff" data-ref="handoff" title="Send this conversation to another model" aria-expanded="false">
        <span class="cm-handoff-icon">↗</span><span class="cm-handoff-text">Hand off</span>
      </button>
      <div class="cm-menu" data-ref="menu" hidden>
        <div class="cm-menu-title">Continue this chat in…</div>
        <button data-target="chatgpt"><span class="cm-mi" style="background:#10a37f">G</span>ChatGPT</button>
        <button data-target="gemini"><span class="cm-mi" style="background:#4285f4">✦</span>Gemini</button>
        <button data-target="grok"><span class="cm-mi" style="background:#000">𝕏</span>Grok</button>
      </div>
    </div>
  `;

  const q = (ref) => bar.querySelector(`[data-ref="${ref}"]`);
  dom = {
    bar,
    dot: q("dot"), label: q("label"), pct: q("pct"), track: q("track"), fill: q("fill"),
    msgs: q("msgs"), model: q("model"), reset: q("reset"),
    wkDot: q("wkDot"), wkFill: q("wkFill"), wkPct: q("wkPct"), wkReset: q("wkReset"),
    handoff: q("handoff"), menu: q("menu"),
  };

  dom.handoff.addEventListener("click", (e) => {
    e.stopPropagation();
    state.menuOpen = !state.menuOpen;
    applyMenuState();
  });
  dom.menu.querySelectorAll("button[data-target]").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      handoff(b.dataset.target);
    });
  });
}

function applyMenuState() {
  if (!dom) return;
  dom.menu.hidden = !state.menuOpen;
  dom.handoff.setAttribute("aria-expanded", state.menuOpen ? "true" : "false");
}

function setIfChanged(el, prop, value) {
  if (el[prop] !== value) el[prop] = value;
}
function setAttrIfChanged(el, name, value) {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}

function updateBar() {
  if (!dom) return;

  state.model = detectModelFromDom() || state.model;

  const sessP = state.usagePct != null ? state.usagePct : 0;
  const wkP = state.weeklyPct != null ? state.weeklyPct : 0;
  const msgs = state.msgsLeft != null ? state.msgsLeft : "—";
  const resetCd = countdown(state.resetAt);
  const wkReset = weekdayShort(state.weeklyResetAt);
  const sessLevel = levelFor(sessP);
  const wkLevel = levelFor(wkP);

  const polledAgo = state.lastPolledAt
    ? Math.round((Date.now() - state.lastPolledAt) / 1000) + "s ago"
    : "never";
  const tip = `Endpoint: ${state.rawEndpoint || "—"}\nLast poll: ${polledAgo}`;

  setAttrIfChanged(dom.dot, "data-level", sessLevel);
  setAttrIfChanged(dom.label, "title", tip);
  setAttrIfChanged(dom.pct, "data-level", sessLevel);
  setIfChanged(dom.pct, "textContent", state.usagePct != null ? sessP + "%" : "—");
  setAttrIfChanged(dom.track, "data-level", sessLevel);
  setAttrIfChanged(dom.track, "title", `Session usage: ${sessP}%`);
  setAttrIfChanged(dom.fill, "data-level", sessLevel);
  if (dom.fill.style.width !== sessP + "%") dom.fill.style.width = sessP + "%";

  setIfChanged(dom.msgs, "textContent",
    (typeof msgs === "number" ? "~" + msgs : msgs) + " msgs");
  setIfChanged(dom.model, "textContent", state.model);
  setIfChanged(dom.reset, "textContent", resetCd || "—");

  setAttrIfChanged(dom.wkDot, "data-level", wkLevel);
  setAttrIfChanged(dom.wkFill, "data-level", wkLevel);
  if (dom.wkFill.style.width !== wkP + "%") dom.wkFill.style.width = wkP + "%";
  setAttrIfChanged(dom.wkPct, "data-level", wkLevel);
  setIfChanged(dom.wkPct, "textContent", state.weeklyPct != null ? wkP + "%" : "—");
  setIfChanged(dom.wkReset, "textContent", wkReset || "—");
}

function render() {
  if (isDead()) return;
  const bar = ensureBar();
  if (!bar) {
    dom = null;
    return;
  }
  if (!dom || dom.bar !== bar) {
    buildBar(bar);
    applyMenuState();
  }
  updateBar();
}

// ---- Handoff ----
// Pulls the full conversation from Claude's own API (so virtualized / older
// turns are included), and formats it as a labeled transcript with
// attachments, artifacts, and tool use preserved. Falls back to DOM scrape
// if the API is unreachable.
const MAX_HANDOFF_CHARS = 500_000; // upper safety bound

function extractConversationId() {
  const m = location.pathname.match(/\/(?:chat|conversation)s?\/([0-9a-f-]{8,})/i);
  return m ? m[1] : null;
}

async function fetchFullConversation() {
  const convId = extractConversationId();
  const orgId = state.orgId || (await discoverOrgId());
  if (!convId || !orgId) return null;

  // Try the most common shapes; the rendering_mode param is what claude.ai uses.
  const urls = [
    `/api/organizations/${orgId}/chat_conversations/${convId}?tree=True&rendering_mode=messages&render_all_tools=true`,
    `/api/organizations/${orgId}/chat_conversations/${convId}?rendering_mode=messages`,
    `/api/organizations/${orgId}/chat_conversations/${convId}`,
  ];
  for (const url of urls) {
    const data = await jget(url);
    if (data && (Array.isArray(data.chat_messages) || Array.isArray(data.messages))) {
      return data;
    }
  }
  return null;
}

function messageText(m) {
  let out = "";
  if (typeof m.text === "string" && m.text.trim()) out += m.text.trim() + "\n";

  const blocks = Array.isArray(m.content) ? m.content : [];
  for (const c of blocks) {
    if (!c || typeof c !== "object") continue;
    if (c.type === "text" && typeof c.text === "string") {
      out += c.text + "\n";
    } else if (c.type === "thinking" && typeof c.thinking === "string") {
      out += `<thinking>\n${c.thinking}\n</thinking>\n`;
    } else if (c.type === "tool_use") {
      const args =
        typeof c.input === "object" ? JSON.stringify(c.input, null, 2) : c.input || "";
      out += `<tool_use name="${c.name || ""}">\n${args}\n</tool_use>\n`;
    } else if (c.type === "tool_result") {
      const body =
        typeof c.content === "string"
          ? c.content
          : Array.isArray(c.content)
          ? c.content.map((x) => x?.text || "").join("\n")
          : "";
      out += `<tool_result>\n${body}\n</tool_result>\n`;
    }
  }
  return out.trim();
}

function attachmentBlock(m) {
  let out = "";
  const atts = Array.isArray(m.attachments) ? m.attachments : [];
  for (const a of atts) {
    const name = a.file_name || a.fileName || "file";
    out += `\n[Attachment: ${name}${a.file_size ? ` (${a.file_size} bytes)` : ""}]\n`;
    if (a.extracted_content) {
      out += "```\n" + String(a.extracted_content).slice(0, 50_000) + "\n```\n";
    }
  }
  const files = Array.isArray(m.files) ? m.files : [];
  for (const f of files) {
    out += `\n[File: ${f.file_name || f.fileName || "file"}${f.file_kind ? ` · ${f.file_kind}` : ""}]\n`;
  }
  return out;
}

function formatTranscript(conv) {
  const messages = conv.chat_messages || conv.messages || [];
  const title = conv.name || conv.title || "Claude conversation";
  const when = conv.created_at ? new Date(conv.created_at).toLocaleString() : "";
  const modelName = state.model || "claude";

  let out = "";
  out += `# Conversation handed off from Claude.ai\n`;
  out += `Title: ${title}\n`;
  if (when) out += `Started: ${when}\n`;
  out += `Original model: ${modelName}\n`;
  out += `Turns: ${messages.length}\n\n`;
  out += `Please read the full transcript below and continue this conversation. Match the tone and direction the user has established. The final turn is from Claude; respond to whatever the user asks next, or pick up where the discussion left off.\n\n`;
  out += `---\n\n`;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const sender = (m.sender || m.role || "").toLowerCase();
    const role =
      sender === "human" || sender === "user" ? "USER" : "ASSISTANT";
    out += `## ${role}${m.created_at ? ` · ${new Date(m.created_at).toLocaleTimeString()}` : ""}\n\n`;
    const body = messageText(m);
    if (body) out += body + "\n";
    out += attachmentBlock(m);
    out += `\n---\n\n`;
  }
  return out;
}

function scrapeFromDom() {
  // Fallback used only when the API call fails. Preserves role ordering by
  // walking the chat root in document order rather than collecting selectors.
  const root =
    document.querySelector('[class*="conversation"], main') || document.body;
  let out = "# Conversation handed off from Claude.ai (DOM fallback)\n\n";
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, null);
  let node;
  while ((node = walker.nextNode())) {
    if (node.matches?.('[data-testid="user-message"]')) {
      out += `## USER\n\n${node.innerText.trim()}\n\n---\n\n`;
    } else if (node.matches?.(".font-claude-message")) {
      out += `## ASSISTANT\n\n${node.innerText.trim()}\n\n---\n\n`;
    }
  }
  return out;
}

function truncateSafely(text) {
  if (text.length <= MAX_HANDOFF_CHARS) return text;
  // Keep the beginning (for context) and the end (most recent turn).
  const head = text.slice(0, Math.floor(MAX_HANDOFF_CHARS * 0.4));
  const tail = text.slice(-Math.floor(MAX_HANDOFF_CHARS * 0.6));
  const omitted = text.length - head.length - tail.length;
  return (
    head +
    `\n\n[… ${omitted.toLocaleString()} characters of middle conversation omitted to fit length limits …]\n\n` +
    tail
  );
}

async function buildHandoffText() {
  const conv = await fetchFullConversation();
  let text;
  if (conv) {
    text = formatTranscript(conv);
    console.debug(TAG, "handoff: full transcript",
      (conv.chat_messages || conv.messages || []).length, "turns,", text.length, "chars");
  } else {
    text = scrapeFromDom();
    console.debug(TAG, "handoff: DOM fallback,", text.length, "chars");
  }
  return truncateSafely(text);
}

async function handoff(target) {
  if (isDead()) return;
  state.menuOpen = false;
  applyMenuState();
  showHandoffStatus("Preparing transcript…");
  try {
    const text = await buildHandoffText();
    if (isDead()) return;
    chrome.runtime.sendMessage({ type: "handoff", target, text });
    showHandoffStatus(`Sent ${text.length.toLocaleString()} chars to ${target}`);
  } catch (e) {
    if (isDead()) return;
    console.error(TAG, "handoff failed", e);
    showHandoffStatus("Handoff failed — see console");
  }
}

// ---- Proactive handoff suggestion ----
// Fires once when session usage crosses SUGGEST_THRESHOLD. Resets when the
// user drops back below SUGGEST_RESET_BELOW (window reset / new session).
// Respects a cooldown so dismissed suggestions don't keep re-popping.
function maybeSuggestHandoff() {
  const pct = state.usagePct;
  if (pct == null) return;

  if (pct < SUGGEST_RESET_BELOW) {
    if (state.suggested) {
      state.suggested = false;
      chrome.storage.local.set({ suggestion: { suggested: false } });
    }
    return;
  }

  if (pct < SUGGEST_THRESHOLD) return;
  if (state.suggested) return;
  if (
    state.suggestionDismissedAt &&
    Date.now() - state.suggestionDismissedAt < SUGGEST_COOLDOWN_MS
  )
    return;

  state.suggested = true;
  chrome.storage.local.set({
    suggestion: { suggested: true, ts: Date.now() },
  });
  showSuggestion(pct);
}

function showSuggestion(pct) {
  let el = document.getElementById("cm-suggest");
  if (el) el.remove();

  el = document.createElement("div");
  el.id = "cm-suggest";
  el.innerHTML = `
    <div class="cm-suggest-head">
      <span class="cm-suggest-dot"></span>
      <span class="cm-suggest-title">Approaching your Claude limit</span>
      <button class="cm-suggest-x" title="Dismiss">×</button>
    </div>
    <div class="cm-suggest-body">
      You're at <b>${pct}%</b> of your 5-hour session. Continue this chat in another model so you don't get cut off mid-task.
    </div>
    <div class="cm-suggest-actions">
      <button class="cm-suggest-btn" data-target="chatgpt">
        <span class="cm-mi" style="background:#10a37f">G</span>ChatGPT
      </button>
      <button class="cm-suggest-btn" data-target="gemini">
        <span class="cm-mi" style="background:#4285f4">✦</span>Gemini
      </button>
      <button class="cm-suggest-btn" data-target="grok">
        <span class="cm-mi" style="background:#000">𝕏</span>Grok
      </button>
    </div>
    <div class="cm-suggest-foot">
      <button class="cm-suggest-snooze">Remind me later</button>
    </div>
  `;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add("show"));

  function dismiss() {
    state.suggestionDismissedAt = Date.now();
    chrome.storage.local.set({
      suggestion: { suggested: true, dismissedAt: state.suggestionDismissedAt },
    });
    el.classList.remove("show");
    setTimeout(() => el.remove(), 250);
  }

  el.querySelector(".cm-suggest-x").addEventListener("click", dismiss);
  el.querySelector(".cm-suggest-snooze").addEventListener("click", dismiss);
  el.querySelectorAll(".cm-suggest-btn").forEach((b) => {
    b.addEventListener("click", () => {
      dismiss();
      handoff(b.dataset.target);
    });
  });

  // Auto-dismiss after 45 seconds so we don't camp on screen forever.
  setTimeout(() => {
    if (document.body.contains(el)) dismiss();
  }, 45_000);
}

function showHandoffStatus(msg) {
  let el = document.getElementById("cm-status");
  if (!el) {
    el = document.createElement("div");
    el.id = "cm-status";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(showHandoffStatus._t);
  showHandoffStatus._t = setTimeout(() => el.classList.remove("show"), 3500);
}

// ---- Styles ----
function injectStyles() {
  if (document.getElementById("cm-styles")) return;
  const s = document.createElement("style");
  s.id = "cm-styles";
  s.textContent = `
    #cm-bar{width:100%;padding:8px 14px 10px;box-sizing:border-box;
      font-family:ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;
      color:#cfcfd1;font-size:12px;line-height:1;user-select:none;}
    #cm-bar .cm-row-stats{display:flex;align-items:center;gap:8px;flex-wrap:nowrap;white-space:nowrap;}
    #cm-bar .cm-row-bottom{display:flex;align-items:center;justify-content:flex-end;gap:10px;margin-top:5px;position:relative;}
    #cm-bar .cm-bottom-times{display:flex;align-items:center;gap:6px;margin-right:auto;}
    #cm-bar .cm-time-label{font-size:10px;text-transform:uppercase;letter-spacing:.8px;color:#6a6a6e;}
    #cm-bar .cm-dot{width:8px;height:8px;border-radius:50%;background:#3fb6c4;
      box-shadow:0 0 8px rgba(63,182,196,.65);display:inline-block;transition:background .3s, box-shadow .3s;}
    #cm-bar .cm-dot[data-level="mid"]{background:#f0c244;box-shadow:0 0 8px rgba(240,194,68,.6);}
    #cm-bar .cm-dot[data-level="high"]{background:#f08544;box-shadow:0 0 10px rgba(240,133,68,.7);}
    #cm-bar .cm-dot[data-level="critical"]{background:#e0524f;box-shadow:0 0 12px rgba(224,82,79,.85);
      animation:cm-pulse-dot 1.2s ease-in-out infinite;}
    @keyframes cm-pulse-dot{
      0%,100%{box-shadow:0 0 10px rgba(224,82,79,.65);}
      50%{box-shadow:0 0 16px rgba(224,82,79,1);}
    }
    #cm-bar .cm-dot-sm{width:5px;height:5px;}
    #cm-bar .cm-label{color:#e8e8ea;font-weight:500;cursor:help;}
    #cm-bar .cm-section{font-size:10.5px;letter-spacing:1.5px;color:#8a8a8e;}
    #cm-bar .cm-pct{font-style:italic;font-family:'Iowan Old Style',Georgia,serif;
      font-size:14px;color:#e8e8ea;margin:0 2px;transition:color .3s;}
    #cm-bar .cm-pct[data-level="mid"]{color:#f0c244;}
    #cm-bar .cm-pct[data-level="high"]{color:#f08544;}
    #cm-bar .cm-pct[data-level="critical"]{color:#e0524f;}

    /* Main session track */
    #cm-bar .cm-track{flex:1;min-width:140px;max-width:320px;height:8px;border-radius:5px;
      background:linear-gradient(90deg,rgba(255,255,255,.04) 0%,rgba(255,255,255,.06) 50%,rgba(224,82,79,.18) 100%);
      border:1px solid rgba(255,255,255,.04);
      overflow:hidden;position:relative;cursor:help;
      box-shadow:inset 0 1px 2px rgba(0,0,0,.4);}
    #cm-bar .cm-fill{display:block;height:100%;border-radius:4px;position:relative;
      transition:width .55s cubic-bezier(.22,1,.36,1), background .35s ease, box-shadow .35s ease;
      background:linear-gradient(90deg,#3fb6c4 0%,#3b6ef5 100%);
      box-shadow:0 0 8px rgba(59,110,245,.45);}
    #cm-bar .cm-fill[data-level="mid"]{
      background:linear-gradient(90deg,#3b6ef5 0%,#f0c244 100%);
      box-shadow:0 0 10px rgba(240,194,68,.45);
    }
    #cm-bar .cm-fill[data-level="high"]{
      background:linear-gradient(90deg,#f0c244 0%,#f08544 100%);
      box-shadow:0 0 12px rgba(240,133,68,.55);
    }
    #cm-bar .cm-fill[data-level="critical"]{
      background:linear-gradient(90deg,#f08544 0%,#e0524f 100%);
      box-shadow:0 0 16px rgba(224,82,79,.7);
      animation:cm-pulse-fill 1.4s ease-in-out infinite;
    }
    @keyframes cm-pulse-fill{
      0%,100%{box-shadow:0 0 10px rgba(224,82,79,.5);}
      50%{box-shadow:0 0 22px rgba(224,82,79,.95);}
    }
    /* Moving shimmer overlay across the whole track */
    #cm-bar .cm-shimmer{position:absolute;top:0;left:0;height:100%;width:100%;pointer-events:none;
      background:linear-gradient(90deg,
        transparent 0%,
        transparent 35%,
        rgba(255,255,255,.18) 50%,
        transparent 65%,
        transparent 100%);
      background-size:200% 100%;
      animation:cm-shimmer 2.8s linear infinite;
      mix-blend-mode:overlay;}
    @keyframes cm-shimmer{
      0%{background-position:120% 0;}
      100%{background-position:-120% 0;}
    }

    /* Mini weekly bar */
    #cm-bar .cm-mini-track{display:inline-block;width:50px;height:4px;border-radius:3px;
      background:linear-gradient(90deg,rgba(255,255,255,.05),rgba(224,82,79,.18));
      overflow:hidden;vertical-align:middle;margin:0 4px;}
    #cm-bar .cm-mini-fill{display:block;height:100%;border-radius:3px;
      transition:width .5s ease, background .3s ease;
      background:linear-gradient(90deg,#3fb6c4,#3b6ef5);}
    #cm-bar .cm-mini-fill[data-level="mid"]{background:linear-gradient(90deg,#3b6ef5,#f0c244);}
    #cm-bar .cm-mini-fill[data-level="high"]{background:linear-gradient(90deg,#f0c244,#f08544);}
    #cm-bar .cm-mini-fill[data-level="critical"]{background:linear-gradient(90deg,#f08544,#e0524f);}
    #cm-bar .cm-wk-pct{color:#8e8e93;transition:color .3s;}
    #cm-bar .cm-wk-pct[data-level="mid"]{color:#f0c244;}
    #cm-bar .cm-wk-pct[data-level="high"]{color:#f08544;}
    #cm-bar .cm-wk-pct[data-level="critical"]{color:#e0524f;}
    #cm-bar .cm-msgs{color:#cfcfd1;}
    #cm-bar .cm-chip{display:inline-block;padding:2px 7px;border-radius:5px;
      background:#2a2a2c;border:1px solid #3a3a3d;color:#cfcfd1;font-size:11px;
      text-transform:lowercase;letter-spacing:.3px;}
    #cm-bar .cm-sep{color:#5a5a5e;}
    #cm-bar .cm-meta{color:#8e8e93;}
    #cm-bar .cm-wk{display:inline-flex;align-items:center;gap:5px;flex-shrink:0;}
    #cm-bar .cm-wk-reset{color:#8e8e93;}
    #cm-bar .cm-handoff{background:#2a2a2c;border:1px solid #3a3a3d;
      color:#e8e8ea;border-radius:6px;padding:4px 10px;cursor:pointer;font-size:11.5px;
      display:inline-flex;align-items:center;gap:6px;font-family:inherit;
      transition:background .15s ease, border-color .15s ease, transform .12s ease;}
    #cm-bar .cm-handoff:hover{background:#34343a;border-color:#5478ee;color:#fff;}
    #cm-bar .cm-handoff:active{transform:scale(.97);}
    #cm-bar .cm-handoff[aria-expanded="true"]{background:#3b6ef5;border-color:#5478ee;color:#fff;}
    #cm-bar .cm-handoff-icon{font-size:13px;line-height:1;display:inline-block;transform:translateY(-1px);}
    #cm-bar .cm-handoff-text{letter-spacing:.2px;}
    #cm-bar .cm-menu{position:absolute;background:#1c1c1e;border:1px solid #3a3a3d;
      border-radius:10px;padding:6px;display:flex;flex-direction:column;gap:2px;min-width:180px;
      box-shadow:0 12px 32px rgba(0,0,0,.55);right:0;bottom:calc(100% + 8px);z-index:10;
      animation:cm-menu-in .12s ease-out;}
    @keyframes cm-menu-in{from{opacity:0;transform:translateY(4px);}to{opacity:1;transform:translateY(0);}}
    #cm-bar .cm-menu-title{font-size:10.5px;letter-spacing:1px;text-transform:uppercase;
      color:#8e8e93;padding:6px 10px 4px;}
    #cm-bar .cm-menu button{background:transparent;border:none;color:#e8e8ea;
      padding:8px 10px;text-align:left;cursor:pointer;border-radius:6px;font-size:12.5px;
      font-family:inherit;display:flex;align-items:center;gap:10px;transition:background .12s ease;}
    #cm-bar .cm-menu button:hover{background:#2a2a2c;color:#fff;}
    #cm-bar .cm-mi{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;
      border-radius:5px;color:#fff;font-size:11px;font-weight:600;flex-shrink:0;}

    #cm-status{position:fixed;bottom:24px;right:24px;background:#1c1c1e;color:#e8e8ea;
      border:1px solid #3a3a3d;border-radius:8px;padding:10px 14px;font-size:12px;
      font-family:ui-sans-serif,system-ui,sans-serif;box-shadow:0 12px 32px rgba(0,0,0,.55);
      opacity:0;transform:translateY(8px);transition:opacity .2s ease, transform .2s ease;
      pointer-events:none;z-index:99999;}
    #cm-status.show{opacity:1;transform:translateY(0);}

    /* Proactive suggestion card */
    #cm-suggest{position:fixed;bottom:24px;right:24px;width:320px;background:#1c1c1e;
      color:#e8e8ea;border:1px solid #3a3a3d;border-radius:12px;padding:14px;
      font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;font-size:12.5px;line-height:1.45;
      box-shadow:0 16px 40px rgba(0,0,0,.6), 0 0 0 1px rgba(224,82,79,.15);
      opacity:0;transform:translateY(12px) scale(.97);
      transition:opacity .25s ease, transform .25s cubic-bezier(.22,1,.36,1);
      z-index:99999;}
    #cm-suggest.show{opacity:1;transform:translateY(0) scale(1);}
    #cm-suggest .cm-suggest-head{display:flex;align-items:center;gap:8px;margin-bottom:6px;}
    #cm-suggest .cm-suggest-dot{width:8px;height:8px;border-radius:50%;background:#e0524f;
      box-shadow:0 0 10px rgba(224,82,79,.8);animation:cm-pulse-dot 1.2s ease-in-out infinite;}
    #cm-suggest .cm-suggest-title{font-weight:600;color:#fff;flex:1;font-size:13px;}
    #cm-suggest .cm-suggest-x{background:transparent;border:none;color:#8e8e93;cursor:pointer;
      font-size:16px;line-height:1;padding:2px 6px;border-radius:4px;transition:background .12s;}
    #cm-suggest .cm-suggest-x:hover{background:#2a2a2c;color:#fff;}
    #cm-suggest .cm-suggest-body{color:#cfcfd1;margin-bottom:12px;}
    #cm-suggest .cm-suggest-body b{color:#f08544;font-weight:600;}
    #cm-suggest .cm-suggest-actions{display:flex;flex-direction:column;gap:4px;}
    #cm-suggest .cm-suggest-btn{display:flex;align-items:center;gap:10px;background:#2a2a2c;
      border:1px solid #3a3a3d;color:#e8e8ea;border-radius:8px;padding:8px 12px;cursor:pointer;
      font-size:12.5px;font-family:inherit;text-align:left;
      transition:background .12s, border-color .12s, transform .1s;}
    #cm-suggest .cm-suggest-btn:hover{background:#34343a;border-color:#5478ee;}
    #cm-suggest .cm-suggest-btn:active{transform:scale(.98);}
    #cm-suggest .cm-suggest-foot{margin-top:10px;border-top:1px solid #2a2a2c;padding-top:10px;text-align:right;}
    #cm-suggest .cm-suggest-snooze{background:transparent;border:none;color:#8e8e93;
      cursor:pointer;font-size:11px;font-family:inherit;padding:4px 6px;}
    #cm-suggest .cm-suggest-snooze:hover{color:#cfcfd1;}
  `;
  document.head.appendChild(s);
}

// ---- Lifecycle ----
const observer = new MutationObserver(() => {
  if (isDead()) return;
  const bar = document.getElementById("cm-bar");
  const card = findComposerCard();
  if (!bar || (card && !card.contains(bar))) render();
});
observer.observe(document.body, { childList: true, subtree: true });

// Live countdown ticker.
_renderInterval = setInterval(() => { if (!isDead()) render(); }, 1000);
// Poll Claude's API at our own cadence even if the alarm hasn't fired yet.
_pollInterval = setInterval(() => { if (!isDead()) poll(); }, POLL_MS);

// All extension → content-script messages routed through one listener.
// Returning false (default) signals synchronous handling; this avoids the
// "message port closed before response was received" warning that Chrome
// raises when two separate listeners both touch sendResponse.

// Refresh shortly after a user submits, since limits move after a response.
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    const t = e.target;
    if (t && t.matches && t.matches('div[contenteditable="true"]')) {
      setTimeout(poll, 4000);
    }
  }
}, true);

// Close handoff menu on outside click or Esc.
document.addEventListener("click", (e) => {
  if (!state.menuOpen) return;
  const bar = document.getElementById("cm-bar");
  if (bar && !bar.contains(e.target)) {
    state.menuOpen = false;
    applyMenuState();
  }
}, true);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.menuOpen) {
    state.menuOpen = false;
    applyMenuState();
  }
});

try {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (isDead() || !msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "relay-poll":
      case "tally-poll":
        poll();
        sendResponse({ ok: true });
        return;
      case "do_handoff":
        if (msg.target) handoff(msg.target);
        sendResponse({ ok: true });
        return;
      case "open_handoff_menu":
        state.menuOpen = true;
        applyMenuState();
        sendResponse({ ok: true });
        return;
    }
  });

  // Restore suggestion state (cooldown / already-shown flag) across reloads.
  chrome.storage.local.get("suggestion", (res) => {
    if (isDead()) return;
    const s = res?.suggestion;
    if (!s) return;
    if (typeof s.dismissedAt === "number") state.suggestionDismissedAt = s.dismissedAt;
    if (s.suggested) state.suggested = true;
  });

  // Restore the previously discovered endpoint, then start polling.
  chrome.storage.local.get("relayEndpoint", (res) => {
    if (isDead()) return;
    if (res?.relayEndpoint) state.rawEndpoint = res.relayEndpoint;
    render();
    poll();
  });
} catch (e) {
  // If the extension context is already dead at load time, clean up.
  selfDestruct();
}
