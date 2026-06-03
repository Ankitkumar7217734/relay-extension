// paste.js
// Runs on ChatGPT / Gemini / Grok. Asks the background worker for any stashed
// handoff text for this tab and drops it into the site's input box.

chrome.runtime.sendMessage({ type: "get_handoff" }, (text) => {
  if (!text) return;

  // Each site uses a different input element. Try them in order; retry a few
  // times because these inputs mount after the page's JS runs.
  const SELECTORS = [
    '#prompt-textarea',                       // ChatGPT
    'div.ProseMirror[contenteditable="true"]',// ChatGPT new editor / Grok
    'rich-textarea div[contenteditable="true"]', // Gemini
    'div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]',
    'textarea[aria-label]',
    'textarea',
  ];

  let tries = 0;
  const timer = setInterval(() => {
    tries++;
    for (const sel of SELECTORS) {
      const el = document.querySelector(sel);
      if (el && isVisible(el)) {
        insert(el, text);
        clearInterval(timer);
        return;
      }
    }
    if (tries > 60) clearInterval(timer); // give up after ~30s
  }, 500);

  function isVisible(el) {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function insert(el, value) {
    el.focus();

    if (el.tagName === "TEXTAREA") {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value"
      ).set;
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    // contenteditable. execCommand("insertText") is the most compatible path
    // for ProseMirror-style rich editors (Grok, new ChatGPT, Gemini) — it
    // dispatches the internal events the editor's controller listens for.
    el.focus();
    const sel = window.getSelection();
    if (sel) {
      sel.removeAllRanges();
      const r = document.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      sel.addRange(r);
    }

    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, value);
    } catch (_) {}

    if (!inserted) {
      // Last-ditch fallback. Some editors will still ignore this, but at least
      // the user sees the text and can manually trigger send.
      el.textContent = value;
      el.dispatchEvent(
        new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" })
      );
    }

    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
});
