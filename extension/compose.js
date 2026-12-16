// Typeahead for WhatsApp Web — inline ghost completion in the message box.
// Tab accepts, Escape dismisses, Enter is never touched.
(() => {
  'use strict';
  if (window.__typeaheadWA) return;
  window.__typeaheadWA = true;

  const DEFAULTS = { enabled: true, ai: false, custom: '' };
  const AI_MIN_CHARS = 8;
  const AI_DEBOUNCE = 420;
  const SUPPRESS_MS = 300;

  let config = { ...DEFAULTS };
  let editor = null;
  let chip = null;
  let current = null;
  let shownFor = null;   // draft text the visible chip was computed from
  let aiTimer = 0;
  let aiSeq = 0;
  let lastAccept = 0;
  let awaitingInput = false;  // after an accept, wait for a real keystroke before asking AI again
  let inserting = false;      // true while we insert an accepted completion ourselves
  const aiCache = new Map();
  const aiPending = new Set();

  // ---------------------------------------------------------------- phrases
  // `phrases` is declared with const in phrases.js and is visible here because
  // both files run in the same isolated world, in order.
  const builtin = (typeof phrases !== 'undefined' && Array.isArray(phrases)) ? phrases : [];

  function allPhrases() {
    const list = builtin.slice();
    if (config.custom) {
      for (const line of String(config.custom).split('\n')) {
        const t = line.trim();
        if (t) list.push(t);
      }
    }
    return list;
  }

  function cmpScore(a, b) {
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return 0;
  }

  // Rank: prefer a completion that starts on a word boundary (" you so much!")
  // over one that splits a word ("s a lot!"), then prefer the shortest
  // completion, then the earlier phrase in the list.
  function matchPhrase(raw) {
    const draft = raw.replace(/^\s+/, '');
    if (draft.length < 2) return null;
    const d = draft.toLowerCase();
    let best = null;
    const list = allPhrases();
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const low = p.toLowerCase();
      if (low.length <= d.length || !low.startsWith(d)) continue;
      const completion = p.slice(draft.length);
      const boundary = /^[\s,.;:!?)\-—]/.test(completion) ? 0 : 1;
      const score = [boundary, completion.trim().length, i];
      if (!best || cmpScore(score, best.score) < 0) {
        best = { score, completion, full: p, source: 'phrase' };
      }
    }
    return best ? { completion: best.completion, full: best.full, source: 'phrase' } : null;
  }

  // ----------------------------------------------------------------- editor
  function visible(el) {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  }

  function findEditor() {
    const nodes = document.querySelectorAll('div[contenteditable="true"], [contenteditable="true"][role="textbox"]');
    for (const el of nodes) {
      if (!visible(el)) continue;
      const label = (el.getAttribute('aria-label') || '').toLowerCase();
      if (el.closest('footer') || label.includes('message') || label.includes('type')) return el;
    }
    return null;
  }

  const STRIP_ZW = /[\u200b\u200e\u200f\ufeff]/g;

  function readText(el) {
    const t = typeof el.innerText === 'string' ? el.innerText : el.textContent;
    return String(t || '').replace(STRIP_ZW, '');
  }

  function caretAtEnd(el) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return false;
    const range = sel.getRangeAt(0);
    if (!range.collapsed) return false;
    if (!el.contains(range.startContainer)) return false;
    const after = document.createRange();
    after.selectNodeContents(el);
    try { after.setStart(range.endContainer, range.endOffset); } catch (e) { return false; }
    return after.toString().replace(STRIP_ZW, '').trim() === '';
  }

  function caretRect(el) {
    const sel = window.getSelection();
    if (sel && sel.rangeCount) {
      const r = sel.getRangeAt(0).cloneRange();
      r.collapse(false);
      const rects = r.getClientRects();
      if (rects && rects.length) return rects[rects.length - 1];
      const b = r.getBoundingClientRect();
      if (b.width || b.height || b.top) return b;
    }
    return el.getBoundingClientRect();
  }

  // ------------------------------------------------------------------- chip
  function ensureChip() {
    if (chip && chip.isConnected) return chip;
    chip = document.createElement('div');
    chip.id = 'typeahead-wa-chip';
    chip.setAttribute('aria-hidden', 'true');
    chip.style.cssText = [
      'position:fixed', 'z-index:2147483000', 'pointer-events:none',
      'display:none', 'max-width:min(560px,70vw)', 'white-space:pre-wrap',
      'font:14px/1.4 "Segoe UI",system-ui,sans-serif', 'letter-spacing:normal',
      'color:#667781', 'background:rgba(255,255,255,.97)',
      'border:1px solid #d1d7db', 'border-radius:9px',
      'box-shadow:0 2px 10px rgba(11,20,26,.18)', 'padding:4px 8px'
    ].join(';');
    document.body.appendChild(chip);
    return chip;
  }

  function hint() {
    const s = document.createElement('span');
    s.textContent = '\u21e5';
    s.style.cssText = 'margin-left:6px;color:#8696a0;font-size:12px';
    return s;
  }

  function place(el) {
    const c = ensureChip();
    const rect = caretRect(el);
    const box = el.getBoundingClientRect();
    const w = c.offsetWidth;
    const h = c.offsetHeight;
    let left = Math.round(rect.left || box.left);
    const maxLeft = Math.max(8, Math.min(window.innerWidth - w - 8, box.right - w));
    left = Math.max(8, Math.min(left, maxLeft));
    let top = Math.round((rect.bottom || box.bottom) + 4);
    if (top + h > window.innerHeight - 8) top = Math.max(8, Math.round(rect.top - h - 4));
    c.style.left = left + 'px';
    c.style.top = top + 'px';
  }

  function show(s) {
    const el = editor || (editor = findEditor());
    if (!el) return;
    current = s;
    shownFor = readText(el);
    const c = ensureChip();
    c.textContent = s.completion;
    c.appendChild(hint());
    c.style.display = 'block';
    place(el);
  }

  function hideChip() {
    current = null;
    shownFor = null;
    if (chip) chip.style.display = 'none';
  }

  function dismiss() {
    aiSeq++;
    clearTimeout(aiTimer);
    hideChip();
  }

  // --------------------------------------------------------------- ai (bg)
  function askAI(draft) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({ type: 'typeahead:complete', draft }, res => {
          if (chrome.runtime.lastError || !res || res.error || !res.completion) return resolve(null);
          resolve({ completion: res.completion, full: res.full, source: 'ai' });
        });
      } catch (e) { resolve(null); }
    });
  }

  // ---------------------------------------------------------------- update
  function update() {
    try {
      updateNow();
    } catch (e) {
      console.warn('[typeahead] update failed:', (e && e.message) || e);
    }
  }

  function updateNow() {
    clearTimeout(aiTimer);
    const found = findEditor();
    if (found !== editor) { editor = found; hideChip(); }
    if (!editor || !config.enabled) return hideChip();
    if (Date.now() - lastAccept < SUPPRESS_MS) return hideChip();
    if (!caretAtEnd(editor)) return hideChip();

    const raw = readText(editor);
    const phrase = matchPhrase(raw);
    if (phrase) { aiSeq++; return show(phrase); }
    hideChip();
    if (!config.ai || awaitingInput) return;

    const draft = raw.trim();
    if (draft.length < AI_MIN_CHARS) return;
    if (aiCache.has(draft)) {
      const hit = aiCache.get(draft);
      return hit ? show(hit) : undefined;
    }
    if (aiPending.has(draft)) return;
    const seq = ++aiSeq;
    aiTimer = setTimeout(async () => {
      aiPending.add(draft);
      const res = await askAI(draft);
      aiPending.delete(draft);
      if (seq !== aiSeq || !editor || !config.enabled) return;
      if (!res) { aiCache.set(draft, null); return; }
      aiCache.set(draft, res);
      if (aiCache.size > 60) aiCache.delete(aiCache.keys().next().value);
      if (caretAtEnd(editor) && readText(editor).trim() === draft) show(res);
    }, AI_DEBOUNCE);
  }

  // ---------------------------------------------------------------- accept
  function accept() {
    const s = current;
    const el = editor;
    if (!s || !el) return;
    if (shownFor !== null && readText(el) !== shownFor) return hideChip();
    const completion = s.completion;
    hideChip();
    lastAccept = Date.now();
    inserting = true;
    aiSeq++;
    el.focus();
    const sel = window.getSelection();
    if (sel && sel.rangeCount) {
      const r = sel.getRangeAt(0).cloneRange();
      r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
    }
    let done = false;
    try { done = document.execCommand('insertText', false, completion); } catch (e) { done = false; }
    if (!done && sel && sel.rangeCount) {
      // Fallback for editors that refuse execCommand: insert a text node and
      // fire an InputEvent so framework listeners still see the change.
      try {
        const r = sel.getRangeAt(0);
        const node = document.createTextNode(completion);
        r.insertNode(node);
        r.setStartAfter(node);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: completion }));
      } catch (e) { /* give up silently; the draft is untouched */ }
    }
    setTimeout(() => { inserting = false; awaitingInput = true; if (editor) place(editor); }, 0);
  }

  // --------------------------------------------------------------- events
  function onKeyDown(e) {
    if (!current) return;
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      accept();
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      dismiss();
    } else if (e.key === 'Enter') {
      dismiss();
    }
  }

  let inputTimer = 0;
  function onInput(e) {
    const t = e.target;
    if (!t || !t.closest || !t.closest('[contenteditable="true"]')) return;
    if (inserting) return;
    awaitingInput = false;
    editor = findEditor();
    // Drop a stale chip on the keystroke, not on the debounce tick: otherwise
    // Tab pressed inside the debounce window would insert the wrong text.
    if (current && editor && shownFor !== readText(editor)) hideChip();
    clearTimeout(inputTimer);
    inputTimer = setTimeout(update, 60);
  }

  function onFocusIn(e) {
    const t = e.target;
    if (t && t.closest && t.closest('[contenteditable="true"]')) {
      editor = findEditor();
      clearTimeout(inputTimer);
      inputTimer = setTimeout(update, 60);
    }
  }

  function onMouseDown(e) {
    if (editor && e.target && !editor.contains(e.target) && e.target !== chip) hideChip();
  }

  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('input', onInput, true);
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('selectionchange', () => {
    if (!current) return;
    clearTimeout(inputTimer);
    inputTimer = setTimeout(() => { if (current) update(); }, 120);
  });
  document.addEventListener('mousedown', onMouseDown, true);
  window.addEventListener('scroll', () => { if (current && editor) place(editor); }, true);
  window.addEventListener('resize', () => { if (current && editor) place(editor); });

  // ---------------------------------------------------------------- config
  function load() {
    try {
      chrome.storage.local.get(DEFAULTS).then(v => {
        config = { ...DEFAULTS, ...v };
        update();
      });
      chrome.storage.onChanged.addListener(changes => {
        for (const k of Object.keys(changes)) {
          if (k in DEFAULTS) config[k] = changes[k].newValue;
        }
        aiCache.clear();
        if (!config.enabled) dismiss();
        update();
      });
    } catch (e) { /* storage unavailable: keep defaults */ }
  }

  load();
})();
