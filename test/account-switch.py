"""End-to-end regression with two synthetic accounts, local Chrome and isolated storage."""
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
WATCH = "fund_tracker_watchlist"
COST = "fund_tracker_watchlist_cost"


def login(page, username):
    page.locator("#username").fill(username)
    page.locator("#submit").click()
    page.wait_for_selector(".tab-btn[aria-current=page]")
    assert page.locator("#user-chip-name").inner_text() == username


def assert_codes(page, codes):
    actual = page.locator("#watchlist-grid .watchlist-item").evaluate_all(
        "(rows) => rows.map(row => row.dataset.code)"
    )
    assert actual == codes, (actual, codes)


def check(base, data):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome")
        context = browser.new_context()
        # Stub the public market-data responses; authentication, configuration and SSE are real.
        context.route("**/api/fetch", lambda r: r.fulfill(json={"success": False, "message": "offline"}))
        page = context.new_page()
        page.goto(base)
        page.evaluate("""() => {
          localStorage.setItem('fund_tracker_watchlist','["699999"]');
          localStorage.setItem('fund_tracker_watchlist_cost','{"699999":{"cost":25,"shares":99}}');
          localStorage.setItem('ft_detail_tabs','[{"code":"699999","name":"旧详情"}]');
          localStorage.setItem('ft:account:bravo:fund_tracker_watchlist','["688888"]');
        }""")
        login(page, "alpha")
        assert_codes(page, ["600000"])
        assert page.locator(".detail-tab").count() == 0
        page.evaluate("""async () => {
          AppStorage.setItem('fund_tracker_watchlist_remarks','{"600000":"A备注"}');
          await AppStorage.flush();
        }""")
        second = context.new_page()
        second.goto(base)
        second.wait_for_selector(".tab-btn[aria-current=page]")
        old_binding = second.evaluate("window.FundAccountContext.binding")
        page.click("#user-chip")
        second.wait_for_selector("#username")
        login(page, "bravo")
        assert_codes(page, [])
        assert page.evaluate("window.AppState.watchlistCost") == {}
        assert page.evaluate("window.AppState.watchlistRemarks") == {}
        assert page.evaluate("AppStorage.getItem('fund_tracker_watchlist')") is None
        assert page.evaluate("localStorage.getItem('fund_tracker_watchlist')") == '["699999"]'
        assert page.evaluate("localStorage.getItem('ft_detail_tabs')") is not None

        # Emulate a delayed A request after another tab has acquired B's cookie.
        for headers in ({"x-ft-account": old_binding}, {}):
            status = page.evaluate("""async headers => (await fetch('/api/config/patch', {
              method:'POST',headers,body:JSON.stringify({changes:{fund_tracker_watchlist:'["699999"]'}})
            })).status""", headers)
            assert status == 409, status
        page.evaluate("""async () => {
          AppStorage.setItem('fund_tracker_watchlist','["000001"]');
          await AppStorage.flush();
        }""")
        page.reload()
        page.wait_for_selector(".tab-btn[aria-current=page]")
        assert_codes(page, ["000001"])
        page.click("#user-chip")
        login(page, "alpha")
        assert_codes(page, ["600000"])
        assert page.evaluate("window.AppState.watchlistRemarks['600000']") == "A备注"
        assert page.evaluate("window.AppState.watchlistCost['600000'].shares") == 10
        assert page.evaluate("localStorage.getItem('fund_tracker_watchlist')") == '["699999"]'
        a = json.loads((data / "users/alpha/config.json").read_text())["data"]
        b = json.loads((data / "users/bravo/config.json").read_text())["data"]
        assert a[WATCH] == ["600000"] and b[WATCH] == ["000001"]
        assert a[COST]["600000"]["shares"] == 10 and COST not in b
        page.route("**/api/config", lambda r: r.fulfill(status=503, json={"message": "offline"}))
        page.reload()
        page.get_by_role("alert").wait_for()
        assert page.locator("#watchlist-grid").count() == 0
        page.get_by_role("button", name="切换账户").click()
        page.wait_for_selector("#username")
        browser.close()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="fund-switch-") as tmp:
        data = Path(tmp)
        (data / "auth.json").write_text(json.dumps({"users": {"alpha": {}, "bravo": {}}, "sessions": {}}))
        folder = data / "users/alpha"
        folder.mkdir(parents=True)
        (folder / "config.json").write_text(json.dumps({"version": 2, "data": {
            WATCH: ["600000"], COST: {"600000": {"shares": 10, "cost": 12}},
        }}))
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        env = {**os.environ, "DATA_DIR": tmp, "PORT": str(port), "HOST": "127.0.0.1"}
        with subprocess.Popen(["node", "server/server.js"], cwd=ROOT, env=env,
                              stdout=subprocess.PIPE, text=True) as server:
            try:
                assert server.stdout.readline()
                check(f"http://127.0.0.1:{port}", data)
                print("PASS A → B → A, legacy preservation, two tabs, delayed write and on-disk ownership")
            finally:
                server.terminate()
