"""Measure local navigation readiness using installed Playwright and Chrome.

Run from the repository root. Pass other checkouts as arguments to compare them.
The test uses a temporary user store and a new browser context for each sample.
"""

import json
import os
from pathlib import Path
import socket
import statistics
import subprocess
import sys
import tempfile

from playwright.sync_api import sync_playwright


READY_PROBE = """
(() => {
  const observer = new MutationObserver(() => {
    if (document.querySelector('.tab-btn[aria-current=page]')) {
      window.navigationReadyMs = performance.now();
      observer.disconnect();
    }
  });
  observer.observe(document, {subtree: true, attributes: true, attributeFilter: ['aria-current']});
})()
"""


def measure(browser, root, port):
    base = f"http://127.0.0.1:{port}"
    times = []
    for _ in range(12):
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        try:
            login = context.request.post(f"{base}/api/auth/login", data={"username": "tester"})
            if not login.ok:
                raise RuntimeError(f"Test login returned HTTP {login.status}")
            page = context.new_page()
            page.route("**/api/fetch", lambda route: route.fulfill(json={
                "success": False, "message": "offline", "errorCode": "upstream_error",
            }))
            page.add_init_script(READY_PROBE)
            page.goto(base, wait_until="domcontentloaded")
            page.wait_for_function("Number.isFinite(window.navigationReadyMs)")
            times.append(page.evaluate("window.navigationReadyMs"))
        finally:
            context.close()
    samples = times[1:]
    print(f"{root.name}: median={statistics.median(samples):.1f} ms "
          f"(n={len(samples)}, range={min(samples):.1f}–{max(samples):.1f} ms)")


def run(browser, root):
    with tempfile.TemporaryDirectory(prefix="fund-navigation-") as data_dir:
        Path(data_dir, "auth.json").write_text(json.dumps({"users": {"tester": {}}, "sessions": {}}))
        with socket.socket() as port_probe:
            port_probe.bind(("127.0.0.1", 0))
            port = port_probe.getsockname()[1]
        env = {**os.environ, "HOST": "127.0.0.1", "PORT": str(port), "DATA_DIR": data_dir}
        with subprocess.Popen(["node", "server/server.js"], cwd=root, env=env,
                              stdout=subprocess.PIPE, text=True) as server:
            try:
                if not server.stdout.readline():
                    raise RuntimeError("Test service did not start")
                measure(browser, root, port)
            finally:
                server.terminate()


if __name__ == "__main__":
    with sync_playwright() as playwright:
        chrome = playwright.chromium.launch(channel="chrome", headless=True)
        try:
            for checkout in (sys.argv[1:] or ["."]):
                run(chrome, Path(checkout).resolve())
        finally:
            chrome.close()
