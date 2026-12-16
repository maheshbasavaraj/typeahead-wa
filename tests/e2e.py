#!/usr/bin/env python3
"""End-to-end check for the Typeahead WhatsApp Web extension.

Loads the unpacked extension into a real Chromium, serves a fake WhatsApp Web
page (real DOM shape: footer > div[contenteditable] with a child <p>), and
exercises the three behaviours that matter: ghost suggestion, Tab accept,
Escape/Enter dismissal, the enabled toggle, and the local-AI path against a
mock Ollama server.

Run:  uv run --with playwright python tests/e2e.py
"""
import hashlib
import http.server
import json
import os
import pathlib
import re
import socket
import sys
import threading
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"

FAKE_WA = """<!doctype html>
<html><head><meta charset="utf-8"><title>WhatsApp (test double)</title>
<style>
  html,body{margin:0;height:100%;background:#0b141a;color:#e9edef;
            font:15px/1.4 "Segoe UI",system-ui,sans-serif}
  header{height:56px;background:#202c33}
  #panel{padding:16px;height:calc(100% - 160px);overflow:hidden}
  footer{position:fixed;left:0;right:0;bottom:0;height:96px;background:#202c33;
         display:flex;align-items:flex-end;padding:10px}
  #ed{flex:1;min-height:40px;max-height:72px;overflow-y:auto;background:#2a3942;
      border-radius:8px;padding:9px 12px;outline:none;white-space:pre-wrap}
</style></head>
<body>
  <header></header>
  <div id="panel">Chat is a test double served by Playwright.</div>
  <footer>
    <div id="ed" contenteditable="true" role="textbox" aria-label="Type a message"
         data-tab="10"><p><br></p></div>
  </footer>
</body></html>"""

MOCK_ADDITION = " around 11 am"


class Ollama(http.server.BaseHTTPRequestHandler):
    calls = []

    def log_message(self, *a):
        pass

    def _send(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/api/tags"):
            return self._send({"models": [{"name": "gemma4:12b"}]})
        return self._send({"error": "nope"}, 404)

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n).decode("utf-8", "replace")
        Ollama.calls.append(raw)
        try:
            prompt = json.loads(raw).get("prompt", "")
        except Exception:
            prompt = ""
        m = re.search(r"Draft:\s*(.+?)\n", prompt)
        draft = m.group(1) if m else ""
        return self._send({"response": draft + MOCK_ADDITION, "done": True})


def start_mock():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 11434), Ollama)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def port_open(host="127.0.0.1", port=11434):
    s = socket.socket()
    s.settimeout(0.3)
    try:
        return s.connect_ex((host, port)) == 0
    finally:
        s.close()


def extension_id(path: pathlib.Path) -> str:
    digest = hashlib.sha256(str(path).encode()).hexdigest()[:32]
    return "".join(chr(ord("a") + int(c, 16)) for c in digest)


def main():
    if port_open():
        print("!! port 11434 already in use (real Ollama?). AI test will still run.")
    mock = None
    if not port_open():
        mock = start_mock()
        time.sleep(0.3)
        print("mock ollama listening on 127.0.0.1:11434")

    results = []

    def check(name, cond, detail=""):
        results.append((name, bool(cond), detail))
        print(("PASS " if cond else "FAIL ") + name + ((" :: " + detail) if detail else ""))

    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            user_data_dir=str(ROOT / ".pw-profile"),
            headless=False,
            args=[
                f"--disable-extensions-except={EXT}",
                f"--load-extension={EXT}",
                "--no-first-run",
                "--no-default-browser-check",
            ],
            viewport={"width": 1100, "height": 780},
        )

        page = ctx.new_page()
        page.on("console", lambda m: print("   [console:%s] %s" % (m.type, m.text)))
        page.on("pageerror", lambda e: print("   [pageerror] %s" % e))

        page.route("https://web.whatsapp.com/**", lambda route: route.fulfill(
            status=200, content_type="text/html", body=FAKE_WA))
        page.goto("https://web.whatsapp.com/")
        page.wait_for_selector("#ed")
        page.wait_for_timeout(700)  # let content scripts settle

        ed = page.locator("#ed")

        def chip_text():
            loc = page.locator("#typeahead-wa-chip")
            if loc.count() == 0:
                return None
            if not loc.is_visible():
                return None
            return loc.inner_text().replace("\u21e5", "").strip()

        def clear():
            ed.click()
            page.keyboard.press("Control+a")
            page.keyboard.press("Delete")

        def type_draft(text):
            ed.click()
            page.keyboard.press("Control+a")
            page.keyboard.press("Delete")
            page.keyboard.type(text, delay=12)
            page.wait_for_timeout(320)

        # 1. phrase suggestion appears
        type_draft("Thanks for the u")
        t = chip_text()
        check("phrase suggestion shown", t == "pdate.", repr(t))
        page.screenshot(path=str(ROOT / "tests" / "screenshot-chip.png"))

        # 2. Tab accepts and inserts at the caret (inside the child <p>)
        page.keyboard.press("Tab")
        page.wait_for_timeout(250)
        body = ed.inner_text().strip()
        check("Tab inserts completion", body == "Thanks for the update.", repr(body))
        html = ed.inner_html()
        check("editor structure preserved (no textContent clobber)",
              html.strip().startswith("<p") and "</p>" in html, html[:90])
        check("chip hidden after accept", chip_text() is None, repr(chip_text()))

        # 3. Enter is untouched: draft kept, no completion inserted
        type_draft("Good mor")
        t = chip_text()
        check("second suggestion shown", t == "ning!", repr(t))
        page.keyboard.press("Enter")
        page.wait_for_timeout(200)
        check("Enter does not accept", "ning!" not in ed.inner_text(), repr(ed.inner_text()))
        check("chip hidden after Enter", chip_text() is None, repr(chip_text()))

        # 4. Escape dismisses
        clear()
        type_draft("See you tom")
        check("suggestion before Escape", chip_text() == "orrow!", repr(chip_text()))
        page.keyboard.press("Escape")
        page.wait_for_timeout(200)
        check("Escape dismisses", chip_text() is None, repr(chip_text()))

        # 5. mid-message caret gets no suggestion
        clear()
        ed.click()
        page.keyboard.type("Talk to you later. Thanks for the u", delay=8)
        for _ in range(11):
            page.keyboard.press("ArrowLeft")
        page.wait_for_timeout(300)
        check("no suggestion when caret is not at end", chip_text() is None, repr(chip_text()))

        # 6. enabled=false suppresses suggestions (set through the popup)
        ext_id = extension_id(EXT)
        workers = ctx.service_workers
        if workers:
            ext_id = workers[0].url.split("/")[2]
        else:
            try:
                sw = ctx.wait_for_event("serviceworker", timeout=5000)
                ext_id = sw.url.split("/")[2]
            except Exception:
                pass
        popup = ctx.new_page()
        popup.goto(f"chrome-extension://{ext_id}/settings.html")
        popup.wait_for_selector("#enabled")
        check("options page loads", popup.locator("h1").inner_text() == "Typeahead", ext_id)

        popup.uncheck("#enabled")
        popup.click("button")
        popup.wait_for_timeout(300)
        check("save reports Saved", popup.locator("output").inner_text() == "Saved",
              popup.locator("output").inner_text())

        page.bring_to_front()
        clear()
        type_draft("Good mor")
        check("disabled suppresses suggestions", chip_text() is None, repr(chip_text()))

        # 7. stale-chip regression: the keystroke itself must kill a suggestion
        # computed for the previous draft, so Tab inside the debounce window
        # can never insert the wrong completion.
        popup.bring_to_front()
        popup.check("#enabled")
        popup.click("button")
        popup.wait_for_timeout(300)
        page.bring_to_front()
        clear()
        type_draft("Good mor")
        check("stale regression precondition", chip_text() == "ning!", repr(chip_text()))
        page.keyboard.type("e", delay=5)
        check("chip dies on the keystroke, not the debounce tick",
              chip_text() is None, repr(chip_text()))
        # let the "Good more" AI request (fired by this step's own draft) settle
        # so step 8's call-count baseline is clean
        page.wait_for_timeout(900)

        # 8. AI path against the mock Ollama
        popup.bring_to_front()
        popup.check("#enabled")
        popup.check("#ai")
        popup.click("button")
        popup.wait_for_timeout(300)
        page.bring_to_front()

        clear()
        ed.click()
        n_before = len(Ollama.calls)
        page.keyboard.type("can we meet tomorrow", delay=12)
        got = None
        for _ in range(40):
            got = chip_text()
            if got:
                break
            page.wait_for_timeout(100)
        check("AI suggestion from local model", got == MOCK_ADDITION.strip(), repr(got))
        page.keyboard.press("Tab")
        page.wait_for_timeout(300)
        ai_body = ed.inner_text().strip()
        check("AI completion accepted", ai_body == "can we meet tomorrow" + MOCK_ADDITION, repr(ai_body))
        check("exactly one /api/generate for the draft",
              len(Ollama.calls) - n_before == 1,
              f"{len(Ollama.calls) - n_before} call(s): " + repr([c[:400] for c in Ollama.calls[n_before:]]))

        # 9. accepting must not immediately re-trigger the model on the result
        n_after = len(Ollama.calls)
        page.wait_for_timeout(900)
        check("no AI re-fire right after accept",
              len(Ollama.calls) == n_after and chip_text() is None,
              f"{len(Ollama.calls) - n_after} extra call(s), chip={chip_text()!r}")

        page.screenshot(path=str(ROOT / "tests" / "e2e-last.png"))
        ctx.close()

    if mock:
        mock.shutdown()

    failed = [r for r in results if not r[1]]
    print("\n%d checks, %d failed" % (len(results), len(failed)))
    if failed:
        for name, _, detail in failed:
            print("  FAILED:", name, detail)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
