# Typeahead for WhatsApp Web

An inline ghost completion for the WhatsApp Web message box. Type a few words and
the rest of the phrase appears greyed out next to the caret — `Tab` inserts it,
`Escape` drops it, `Enter` still just sends.

Two suggestion sources:

1. **Built-in phrases** (70 common English replies + 2 Kannada) plus your own list.
2. **Optional local AI** — an on-device [Ollama](https://ollama.com) model continues
   the draft when no phrase matches. Nothing leaves the machine: the extension talks
   only to `http://127.0.0.1:11434`, sends at most 240 characters of the draft, and
   never touches chat history or WhatsApp's own data.

## Install

1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode**.
3. **Load unpacked** → select the `extension/` folder in this repo.
4. Reload any open `web.whatsapp.com` tab.

The green puzzle-piece menu → **Typeahead** opens the options page.

## Options

| Control | Default | Meaning |
| --- | --- | --- |
| Suggest as I type | on | Master switch. |
| Local AI · Gemma 4 12B | off | Ask Ollama when no phrase matches. |
| My phrases | empty | One phrase per line, appended to the built-in list. |

### Local AI setup

```bash
ollama pull gemma4:12b     # or any model; the worker picks the first one it finds
ollama serve               # listen on 127.0.0.1:11434
```

The worker prefers `gemma4:12b`, then `gemma4`, `gemma3:12b`, `gemma3:4b`,
`llama3.2:3b`, `qwen3:4b`, then whatever `/api/tags` lists first. It asks for a
2–6 word continuation, 12 s timeout, one request per settled draft (in-flight
requests are deduplicated and results cached).

## Behaviour details

- Suggestions only appear when the caret is at the **end** of the message; editing
  mid-sentence never triggers one.
- Ranking prefers a completion that lands on a word boundary, then the shortest
  completion, then the earlier phrase in the list — so `Thanks for the u` → `pdate.`
  but `Thank` → ` you so much!` rather than `s a lot!`.
- Accepting uses `document.execCommand('insertText')` so WhatsApp's own editor keeps
  its DOM, undo stack and send button state; a text-node + `input` event fallback
  covers editors that refuse the command.
- The chip is a fixed-position overlay with `pointer-events:none`. It is re-placed on
  scroll/resize and never injected inside WhatsApp's React tree.
- A keystroke kills the visible chip immediately (not on the 60 ms debounce tick), so
  `Tab` inside that window can never insert a completion for the previous draft.
- After an accept, the AI is not asked again until you type — so accepting does not
  spawn an endless chain of continuations.

## Tests

`tests/e2e.py` loads the unpacked extension into real Chromium, serves a fake
WhatsApp page (same shape: `footer > div[contenteditable][aria-label="Type a message"]`
with a child `<p>`), and drives it with real keystrokes. It also starts a mock Ollama
on `127.0.0.1:11434` to exercise the AI path, and toggles the real options page.

```bash
PLAYWRIGHT_BROWSERS_PATH="$LOCALAPPDATA/ms-playwright" \
  uv run --with playwright python tests/e2e.py
```

The browser is headed on purpose: Manifest V3 service workers do not start in the
old headless mode. 19 checks cover suggestion, accept, Enter/Escape, mid-message
caret, stale-chip race, the enable toggle, AI suggestion and single-request dedupe.

## Layout

```
extension/manifest.json   MV3 manifest (storage + 127.0.0.1 host permission)
extension/phrases.js      built-in phrase list
extension/compose.js      content script: editor detection, matching, ghost chip
extension/worker.js       service worker: Ollama /api/tags + /api/generate client
extension/settings.html   options popup
extension/settings.js     options logic (chrome.storage.local)
tests/e2e.py              end-to-end browser test
```

## Limitations

- WhatsApp Web DOM changes can break editor detection; the selectors look for any
  visible `contenteditable` inside `footer`, or one labelled "message"/"type".
- Only the composer of the currently open chat is watched (not the quick-reply box
  in the chat list menu).
- Phrase matching is prefix-based from the start of the message; no fuzzy matching.
