/**
 * The scripts the custody server evaluates inside the owner's page. Their
 * results come back to THIS PROCESS and stop here: nothing they return is
 * ever put in a tool result. Caller-supplied selectors cross in through
 * `JSON.stringify`, never through concatenation.
 */

/** Shortest string the diff treats as a candidate credential. */
export const MIN_CANDIDATE_LENGTH = 16;

/**
 * Every credential-shaped token on the page, with a selector for the element
 * it is in. Read from: input and textarea VALUES (a revealed key is often a
 * read-only field), a copy button's `data-clipboard-text`, and
 * whitespace-separated runs of every text node — in the document and in
 * every open shadow root. An element inside a shadow root gets a null
 * selector: `document.querySelector` cannot reach it, and a selector built
 * from inside the root could name a different element in the document.
 *
 * A candidate has no whitespace, is at least `MIN_CANDIDATE_LENGTH` long,
 * mixes letters and digits, and is not a URL. Its characters are printable
 * ASCII plus the four a page MASKS a key with (`…`, `•`, `●`, `·`): a masked
 * preview is let through here so the caller can tell "only a masked preview
 * appeared" from "nothing appeared" — `chooseCapture` never keeps one.
 */
export const SNAPSHOT_CANDIDATES = `(() => {
  const MIN = ${MIN_CANDIDATE_LENGTH};
  const path = (el) => {
    if (el.getRootNode() !== document) return null;
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
      if (n.id && document.querySelectorAll('#' + CSS.escape(n.id)).length === 1) { parts.unshift('#' + CSS.escape(n.id)); break; }
      const sibs = n.parentElement ? [...n.parentElement.children].filter((s) => s.tagName === n.tagName) : [n];
      parts.unshift(n.tagName.toLowerCase() + (sibs.length > 1 ? ':nth-of-type(' + (sibs.indexOf(n) + 1) + ')' : ''));
    }
    return parts.join(' > ');
  };
  const out = [];
  const seen = new Set();
  const add = (el, text) => {
    for (const tok of String(text || '').split(/\\s+/)) {
      if (out.length >= 5000) return;
      if (tok.length < MIN || seen.has(tok)) continue;
      if (!/^[\\x21-\\x7e\\u2026\\u2022\\u25cf\\u00b7]+$/.test(tok) || !/[0-9]/.test(tok) || !/[A-Za-z]/.test(tok)) continue;
      if (/^https?:\\/\\//i.test(tok)) continue;
      seen.add(tok);
      out.push({ selector: path(el), token: tok });
    }
  };
  const roots = [document];
  for (let i = 0; i < roots.length && i < 200; i++) {
    const r = roots[i];
    for (const el of r.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  for (const r of roots) {
    for (const el of r.querySelectorAll('input, textarea')) add(el, el.value);
    for (const el of r.querySelectorAll('[data-clipboard-text]')) add(el, el.getAttribute('data-clipboard-text'));
    const root = r === document ? (document.body || document.documentElement) : r;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const p = n.parentElement;
      if (p && p.tagName !== 'SCRIPT' && p.tagName !== 'STYLE') add(p, n.nodeValue);
    }
  }
  return out;
})()`;

/**
 * One element's value: a form field's `value`, else a copy button's
 * `data-clipboard-text`, else its text. Null when nothing matches.
 */
export function elementValue(selector: string): string {
  return `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return null;
  if ('value' in el && typeof el.value === 'string' && el.value) return el.value;
  const clip = el.getAttribute('data-clipboard-text');
  if (clip) return clip;
  return (el.textContent || '').trim();
})()`;
}

/**
 * The COPY TRAP behind `capture_copy`: what a page's Copy button hands the
 * clipboard API, taken in the page before it reaches the clipboard.
 *
 * Armed on the page's main world under a fresh random `key` just before the
 * click, it replaces the three ways a page copies text —
 * `Clipboard.prototype.writeText`, `Clipboard.prototype.write` (a
 * `text/plain` ClipboardItem) and `document.execCommand('copy')` — with
 * versions that RECORD the text and write nothing: the page's promise
 * resolves, its "Copied!" shows, and the Mac's clipboard is never touched.
 * For `execCommand('copy')` the page's own `copy` listeners run against a
 * private DataTransfer, and the selection is the fallback, which is what the
 * browser itself would have copied.
 *
 * A write counts only AFTER a trusted press or click whose path includes the
 * named element (re-queried at that moment, so a button the page re-rendered
 * since arming still counts): a write the page makes on a timer before it,
 * or after a click that landed on something covering the element (a password
 * manager's overlay), is swallowed and not recorded. The system clipboard is
 * never READ, so nothing that was on it before can be taken.
 *
 * This binds the capture against confusion, not against a hostile page: the
 * trap lives in the page's own world, so the page can read or forge its
 * state. That forges nothing a page could not already do — it is the page's
 * own value, and it only ever goes into a handle.
 *
 * Returns "armed", "no-match", or "busy" (another trap is armed in this
 * page). Caller-supplied values cross in through `JSON.stringify`.
 */
export function armCopyTrap(key: string, selector: string): string {
  return `(() => {
  const KEY = ${JSON.stringify(key)};
  if (Object.getOwnPropertyNames(window).some((n) => n.startsWith('__stradCopyTrap_'))) return 'busy';
  const SEL = ${JSON.stringify(selector)};
  const el = document.querySelector(SEL);
  if (!el) return 'no-match';
  const st = { clicked: false, offTarget: 0, early: 0, copies: [] };
  const CP = typeof Clipboard === 'function' ? Clipboard.prototype : null;
  const orig = { writeText: CP && CP.writeText, write: CP && CP.write, exec: Document.prototype.execCommand };
  const PRESS = ['pointerdown', 'mousedown', 'click'];
  const onClick = (e) => {
    if (!e.isTrusted) return;
    const now = document.querySelector(SEL);
    const path = e.composedPath();
    if (path.includes(el) || (now && path.includes(now))) st.clicked = true;
    else if (!st.clicked && e.type === 'click') st.offTarget++;
  };
  for (const t of PRESS) window.addEventListener(t, onClick, true);
  const take = (text) => {
    if (!st.clicked) { st.early++; return; }
    if (typeof text === 'string') st.copies.push(text);
  };
  if (CP) {
    CP.writeText = function (text) { take(String(text)); return Promise.resolve(); };
    CP.write = function (items) {
      // Whether the click came first is decided now, not when the item's
      // text resolves.
      if (!st.clicked) { st.early++; return Promise.resolve(); }
      return (async () => {
        for (const it of items || []) {
          if (it && it.types && it.types.includes('text/plain')) {
            try { const t = await (await it.getType('text/plain')).text(); if (typeof t === 'string') st.copies.push(t); } catch {}
          }
        }
      })();
    };
  }
  Document.prototype.execCommand = function (cmd, ...rest) {
    if (String(cmd).toLowerCase() !== 'copy') return orig.exec.call(this, cmd, ...rest);
    let text = '';
    try {
      const dt = new DataTransfer();
      const target = document.activeElement || document.body || document;
      const ev = new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
      target.dispatchEvent(ev);
      // As the browser does: a listener's data only when it cancelled the
      // default, otherwise the selection.
      if (ev.defaultPrevented) text = dt.getData('text/plain');
    } catch {}
    if (!text) {
      const a = document.activeElement;
      if (a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') && typeof a.selectionStart === 'number')
        text = a.value.slice(a.selectionStart, a.selectionEnd);
      else text = String(getSelection() || '');
    }
    take(text);
    return true;
  };
  Object.defineProperty(window, '__stradCopyTrap_' + KEY, {
    configurable: true,
    value: {
      state: st,
      disarm() {
        if (CP) { CP.writeText = orig.writeText; CP.write = orig.write; }
        Document.prototype.execCommand = orig.exec;
        for (const t of PRESS) window.removeEventListener(t, onClick, true);
        st.copies.length = 0;
        delete window['__stradCopyTrap_' + KEY];
      },
    },
  });
  return 'armed';
})()`;
}

/** What the trap has seen, or null when it is gone (the page navigated). */
export function readCopyTrap(key: string): string {
  return `(() => {
  const t = window[${JSON.stringify(`__stradCopyTrap_${key}`)}];
  if (!t) return null;
  return { clicked: t.state.clicked, offTarget: t.state.offTarget, early: t.state.early, copies: t.state.copies.slice() };
})()`;
}

/** Put the page's clipboard API back and drop what the trap recorded. */
export function disarmCopyTrap(key: string): string {
  return `(() => {
  const t = window[${JSON.stringify(`__stradCopyTrap_${key}`)}];
  if (t) t.disarm();
  return true;
})()`;
}

/**
 * Overwrite the clipboard with an empty string, for the cases where a copy
 * may have bypassed the trap (a page holding a reference to the original
 * `writeText`). Evaluated in an ISOLATED world where the route allows it, so
 * a page that patched `writeText` cannot fake the answer. Needs the document
 * focused, which the caller arranges with focus emulation.
 */
export const CLEAR_CLIPBOARD = `(() => navigator.clipboard && navigator.clipboard.writeText
  ? navigator.clipboard.writeText('').then(() => true, () => false)
  : false)()`;
