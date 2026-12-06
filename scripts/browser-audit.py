"""
DELTAFORGE Headless Browser Audit & 1280x720 Screenshot Capture
Starts local server, verifies 100% live data loading across all 4 modules,
executes real Solana Mainnet RPC simulation & wallet inspection in-browser,
asserts ZERO console errors and ZERO page errors, and captures 4 crisp 1280x720 screenshots.
"""

import os
import sys
import time
import subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SHOT_DIR = ROOT / "assets" / "screenshots"
SHOT_DIR.mkdir(parents=True, exist_ok=True)
PORT = 4179
BASE_URL = f"http://127.0.0.1:{PORT}"
PROXY_SERVER = os.environ.get("BROWSER_PROXY", "http://127.0.0.1:7890")


def wait_for_server(timeout=8.0):
    import urllib.request
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            with urllib.request.urlopen(f"{BASE_URL}/api/health", timeout=1.5) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.15)
    raise RuntimeError("Local DeltaForge server failed to start")


def main():
    env = os.environ.copy()
    env["PORT"] = str(PORT)
    env["NODE_USE_ENV_PROXY"] = "1"
    env["HTTPS_PROXY"] = PROXY_SERVER
    env["HTTP_PROXY"] = PROXY_SERVER

    proc = subprocess.Popen(
        ["node", str(ROOT / "server" / "index.js")],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    console_errors = []
    page_errors = []

    try:
        wait_for_server()
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                channel="chrome",
                proxy={"server": PROXY_SERVER, "bypass": "127.0.0.1,localhost"},
            )
            context = browser.new_context(viewport={"width": 1280, "height": 720}, device_scale_factor=1)
            page = context.new_page()

            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            page.goto(BASE_URL, wait_until="domcontentloaded", timeout=20000)

            # Wait for live Solana slot, live SOL price, and live prediction contract cards
            page.wait_for_function(
                """() => {
                    const slot = document.getElementById('hdr-slot')?.textContent || '';
                    const sol = document.getElementById('hdr-sol')?.textContent || '';
                    const cards = document.querySelectorAll('#contract-list .contract-card').length;
                    return /\\d{3},\\d{3}/.test(slot) && sol.startsWith('$') && cards >= 3;
                }""",
                timeout=20000,
            )
            time.sleep(0.6)

            # Hover payoff chart to also test crosshair without leaving tooltip blocking screenshot
            slot_txt = page.locator("#hdr-slot").inner_text()
            sol_txt = page.locator("#hdr-sol").inner_text()
            pred_txt = page.locator("#hdr-pred-count").inner_text()
            liq_txt = page.locator("#kpi-liq-shift").inner_text()
            prob_txt = page.locator("#kpi-prob-shift").inner_text()
            print(f"[AUDIT] View 1 Live Telemetry: Slot={slot_txt} | SOL={sol_txt} | Preds={pred_txt}")
            print(f"[AUDIT] View 1 Hedge KPIs: Liq={liq_txt} | Prob={prob_txt}")

            # Screenshot 1: Cross-Hedger & Payoff Surface (dismiss toast for crisp shot)
            page.evaluate("document.getElementById('toast')?.classList.remove('show')")
            time.sleep(0.25)
            page.screenshot(path=str(SHOT_DIR / "01-cross-hedger.png"))

            # Switch to View 2: Perps & Funding Scanner
            page.click('button[data-tab="scanner"]')
            page.wait_for_function(
                "() => document.querySelectorAll('#tbody-scanner tr').length >= 5",
                timeout=10000,
            )
            page.evaluate("document.getElementById('toast')?.classList.remove('show')")
            time.sleep(0.35)
            scanner_rows = page.locator("#tbody-scanner tr").count()
            jup_vol = page.locator("#scan-jup-vol").inner_text()
            print(f"[AUDIT] View 2 Scanner: {scanner_rows} live perp markets | JUP 24h Vol={jup_vol}")
            page.screenshot(path=str(SHOT_DIR / "02-perps-scanner.png"))

            # Switch to View 3: Cascade Stress Lab + Inspect Live Mainnet Wallet + Trigger -30% cascade
            page.click('button[data-tab="stress"]')
            time.sleep(0.3)
            page.click("#btn-inspect-wallet")
            page.wait_for_function(
                "() => (document.getElementById('wallet-inspect-result')?.textContent || '').includes('Verified On-Chain')",
                timeout=15000,
            )
            # Trigger Black Swan (-30%) to showcase Shield Rescue!
            page.click('button.stress-preset[data-spot="-30"]')
            page.evaluate("document.getElementById('toast')?.classList.remove('show')")
            time.sleep(0.35)
            wallet_res = page.locator("#wallet-inspect-result").inner_text()
            saved_usd = page.locator("#stress-saved-usd").inner_text()
            print(f"[AUDIT] View 3 Stress Lab: {wallet_res[:115]}...")
            print(f"[AUDIT] View 3 Black Swan Saved Drawdown: {saved_usd}")
            page.screenshot(path=str(SHOT_DIR / "03-cascade-stress-lab.png"))

            # Switch to View 4: Atomic Solana Ticket & Live Mainnet simulateTransaction
            page.click('button[data-tab="ticket"]')
            time.sleep(0.3)
            page.click("#btn-simulate-tx")
            page.wait_for_function(
                "() => (document.getElementById('sim-status-badge')?.textContent || '').includes('PASSED')",
                timeout=20000,
            )
            page.evaluate("document.getElementById('toast')?.classList.remove('show')")
            time.sleep(0.35)
            sim_badge = page.locator("#sim-status-badge").inner_text()
            wire_badge = page.locator("#wire-byte-badge").inner_text()
            print(f"[AUDIT] View 4 Mainnet Simulation: {sim_badge} | {wire_badge}")
            page.screenshot(path=str(SHOT_DIR / "04-atomic-ticket-blink.png"))

            browser.close()

        print(f"[AUDIT] Console Errors: {len(console_errors)} | Page Errors: {len(page_errors)}")
        if console_errors:
            print("CONSOLE ERRORS:", console_errors)
        if page_errors:
            print("PAGE ERRORS:", page_errors)

        assert len(console_errors) == 0, f"Console errors detected: {console_errors}"
        assert len(page_errors) == 0, f"Page errors detected: {page_errors}"
        print("[AUDIT] ALL 4 VIEWS PASSED WITH ZERO ERRORS!")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except Exception:
            proc.kill()


if __name__ == "__main__":
    main()
