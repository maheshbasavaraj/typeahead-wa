// Background service worker: talks to a local Ollama instance only.
// Nothing leaves the machine. No chat history is sent, just the draft.
'use strict';

const ENDPOINT = 'http://127.0.0.1:11434';
const PREFERRED = ['gemma4:12b', 'gemma4', 'gemma3:12b', 'gemma3:4b', 'llama3.2:3b', 'qwen3:4b'];
const MAX_DRAFT = 240;
const TIMEOUT_MS = 12000;

let cachedModel = '';

async function pickModel() {
  if (cachedModel) return cachedModel;
  try {
    const r = await fetch(ENDPOINT + '/api/tags', { cache: 'no-store' });
    if (!r.ok) return '';
    const data = await r.json();
    const names = (data.models || []).map(m => m.name).filter(Boolean);
    for (const want of PREFERRED) {
      const hit = names.find(n => n === want || n.startsWith(want + ':') || n.split(':')[0] === want);
      if (hit) return (cachedModel = hit);
    }
    return (cachedModel = names[0] || '');
  } catch (e) {
    return '';
  }
}

const PROMPT = draft =>
  'You are a typing assistant inside a chat app. Continue the unfinished message.\n' +
  'Rules:\n' +
  '- Reply with the full message only, starting with exactly the same words as the draft.\n' +
  '- Add 2 to 6 words. Same language, same tone.\n' +
  '- No quotes, no explanation, no markdown.\n\n' +
  'Draft: ' + draft + '\n' +
  'Message:';

function tidy(text, draft) {
  let out = String(text || '').split('\n').map(s => s.trim()).filter(Boolean)[0] || '';
  out = out.replace(/^[\s"'`*]+|[\s"'`*]+$/g, '').replace(/\s+/g, ' ');
  if (!out) return null;
  const d = draft.trim();
  const low = out.toLowerCase();
  const dl = d.toLowerCase();
  if (!low.startsWith(dl)) {
    // Model answered with only the added words. Rebuild, but keep it short.
    if (out.length > 80) return null;
    out = d + (/\s$/.test(d) ? '' : ' ') + out;
  }
  const full = out;
  if (full.length > d.length + 90) return null;
  const completion = full.slice(d.length);
  if (!completion || !completion.trim()) return null;
  return { full, completion };
}

async function complete(draft) {
  const model = await pickModel();
  if (!model) return { error: 'ollama-unreachable' };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(ENDPOINT + '/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctl.signal,
      body: JSON.stringify({
        model,
        prompt: PROMPT(draft),
        stream: false,
        think: false,
        options: { temperature: 0.3, num_ctx: 2048, num_predict: 40, stop: ['\n'] }
      })
    });
    if (!r.ok) return { error: 'ollama-http-' + r.status };
    const data = await r.json();
    const cleaned = tidy(data && (data.response || data.message && data.message.content), draft);
    if (!cleaned) return { error: 'empty-completion' };
    return cleaned;
  } catch (e) {
    return { error: e && e.name === 'AbortError' ? 'timeout' : 'request-failed' };
  } finally {
    clearTimeout(timer);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'typeahead:complete') return;
  const url = (sender && sender.tab && sender.tab.url) || '';
  if (!url.startsWith('https://web.whatsapp.com/')) {
    sendResponse({ error: 'bad-origin' });
    return;
  }
  if (typeof msg.draft !== 'string' || !msg.draft.trim()) {
    sendResponse({ error: 'empty-draft' });
    return;
  }
  complete(msg.draft.slice(0, MAX_DRAFT)).then(sendResponse, () => sendResponse({ error: 'failed' }));
  return true; // keep the message channel open for the async reply
});

// Diagnostics for the options page / manual testing.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'typeahead:status') return;
  pickModel().then(model => sendResponse({ ok: !!model, model }));
  return true;
});
