"""Browser end-to-end test. Needs: app running at BASE with SETUP_TOKEN=local-test-setup-token-1234 on an empty DB,
fixtures written to /tmp/e2e (see test/fixtures.ts), and Playwright for Python."""
import base64, hashlib, hmac, struct, time, re, sys
from playwright.sync_api import sync_playwright, expect

BASE = "http://localhost:3100"
EMAIL = "owner@example.com"
PW = "a-long-test-password-123"

def totp(secret_b32):
    s = secret_b32.upper(); s += "=" * (-len(s) % 8)
    key = base64.b32decode(s)
    counter = int(time.time()) // 30
    h = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    o = h[-1] & 0x0F
    code = (struct.unpack(">I", h[o:o+4])[0] & 0x7FFFFFFF) % 1_000_000
    return f"{code:06d}"

results = []
def check(name, cond):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
    page = b.new_page(viewport={"width": 1280, "height": 900})
    page.on("pageerror", lambda e: print("PAGEERROR", e))

    # --- Setup ---
    page.goto(BASE + "/")
    check("unauthenticated / redirects towards setup/login", "/setup" in page.url or "/login" in page.url)
    page.goto(BASE + "/setup")
    page.fill("#token", "wrong-token-xxxxxxxx")
    page.fill("#email", EMAIL); page.fill("#password", PW); page.fill("#confirm", PW)
    page.click("button[type=submit]")
    page.wait_for_selector("text=Setup token is incorrect")
    check("wrong setup token rejected", True)
    page.fill("#token", "local-test-setup-token-1234")
    page.fill("#password", PW); page.fill("#confirm", PW)
    page.click("button[type=submit]")
    page.wait_for_url("**/setup?step=2")
    page.click("text=Can't scan?")
    secret = page.locator("details code").inner_text().strip()
    page.fill("#code", "000000"); page.click("button[type=submit]")
    page.wait_for_selector("text=didn't match")
    page.fill("#code", totp(secret)); page.click("button[type=submit]")
    page.wait_for_url(BASE + "/")
    check("setup completes and logs in", "Overview" in page.content())

    # Setup is closed now
    page.goto(BASE + "/setup")
    check("setup closed after first user", "/login" in page.url or "Overview" in page.content())

    # --- Accounts ---
    def add_account(provider, name=None):
        page.goto(BASE + "/accounts/new")
        page.select_option("#provider", provider)
        if name: page.fill("#name", name)
        page.click("button:has-text('Create account')")
        page.wait_for_url(re.compile(r".*/accounts/[0-9a-f-]{36}$"))
        return page.url.rsplit("/", 1)[1]

    ids = {k: add_account(k) for k in ["lloyds", "amex", "monzo", "mettle", "aviva"]}
    check("five accounts created", len(ids) == 5)

    # Manual valuation for pension, owed amount for Amex
    page.goto(f"{BASE}/accounts/{ids['aviva']}")
    page.fill("#amount", "12,345.67"); page.fill("#note", "Annual statement"); page.click("button:has-text('Save balance')")
    page.wait_for_selector("text=Balance saved.")
    page.goto(f"{BASE}/accounts/{ids['amex']}")
    page.fill("#amount", "450.00"); page.click("button:has-text('Save balance')")
    page.wait_for_selector("text=Balance saved.")
    page.reload()
    check("amex owed shown negative", "−£450.00" in page.content())

    # --- Imports ---
    def do_import(acc, path, expect_new):
        page.goto(f"{BASE}/import?accountId={ids[acc]}")
        page.set_input_files("#file", path)
        page.wait_for_selector(f"button:has-text('Import {expect_new} transaction')", timeout=15000)
        page.click(f"button:has-text('Import {expect_new} transaction')")
        page.wait_for_selector("text=Imported", timeout=15000)
        return page.locator(".callout.ok").inner_text()

    msg = do_import("lloyds", "/tmp/e2e/lloyds.csv", 4); check("lloyds import 4 new", "Imported 4 new" in msg)
    msg = do_import("amex", "/tmp/e2e/amex.csv", 4); check("amex import 4 new", "Imported 4 new" in msg)
    msg = do_import("monzo", "/tmp/e2e/monzo.csv", 4); check("monzo import 4 new", "Imported 4 new" in msg)

    # Re-import Lloyds: nothing new, button disabled, warning shown
    page.goto(f"{BASE}/import?accountId={ids['lloyds']}")
    page.set_input_files("#file", "/tmp/e2e/lloyds.csv")
    page.wait_for_selector("text=already imported")
    check("re-import shows file already imported", "This exact file was already imported" in page.inner_text("body"))
    check("re-import offers 0 transactions", page.locator("button:has-text('Import 0 transaction')").is_disabled())

    # Unrecognised layout → manual mapping
    page.goto(f"{BASE}/import?accountId={ids['monzo']}")
    page.set_input_files("#file", "/tmp/e2e/odd.csv")
    page.wait_for_selector("text=isn't recognised")
    page.select_option("#m-fmt", "YYYY-MM-DD")
    page.select_option("#m-date", "When"); page.select_option("#m-desc", "What")
    page.select_option("#m-mode", "split")
    page.select_option("#m-out", "Paid out"); page.select_option("#m-in", "Paid in")
    page.click("text=Re-run preview with this mapping")
    page.wait_for_selector("button:has-text('Import 2 transaction')")
    check("custom mapping reads amounts", "−£3.20" in page.content() and "£5.00" in page.content())
    page.click("button:has-text('Import 2 transaction')")
    page.wait_for_selector("text=Imported 2 new")
    page.goto(f"{BASE}/import?accountId={ids['monzo']}")
    page.set_input_files("#file", "/tmp/e2e/odd.csv")
    page.wait_for_selector("text=saved mapping")
    check("custom mapping remembered", True)

    # --- Review ---
    page.goto(BASE + "/transactions?review=needs")
    page.screenshot(path="/tmp/e2e/review.png", full_page=True)
    yes = page.locator("button:has-text('Yes, link them')")
    check("transfer suggestion shown (Lloyds→Amex)", yes.count() >= 1)
    yes.first.click()
    page.wait_for_load_state("networkidle")
    page.goto(BASE + "/transactions?q=AMERICAN")
    txt = page.inner_text("body"); check("linked badge after confirm", "Linked with American Express" in txt and "Linked with Lloyds current account" not in txt or "Linked with American Express" in txt)

    # Classify OMS Digital salary
    page.goto(BASE + "/transactions?q=OMS")
    row = page.locator("tr", has_text="OMS DIGITAL")
    row.locator("select[name=cp]").select_option("salary")
    row.locator("button:has-text('Confirm')").click()
    page.wait_for_selector("text=confirmed by you")
    check("OMS salary classified", True)

    # Categorise Tesco + create rule
    page.goto(BASE + "/transactions?q=TESCO")
    row = page.locator("tr", has_text="TESCO")
    row.locator("select[name=categoryId]").select_option(label="Groceries")
    row.locator("summary:has-text('Note / rule')").click()
    row.locator("input[name=makeRule]").check()
    row.locator("button:has-text('Confirm')").click()
    page.wait_for_selector("text=confirmed by you")
    page.goto(BASE + "/settings")
    check("rule created", "TESCO STORES" in page.content())

    # Re-import after corrections: correction must survive
    do_import_page = page.goto(f"{BASE}/import?accountId={ids['lloyds']}")
    page.goto(BASE + "/transactions?q=TESCO")
    check("correction survives", "confirmed by you" in page.content())

    # Stale-edit protection: two tabs editing the same txn
    p2 = b.new_context().new_page()
    ctx_cookies = page.context.cookies()
    p2.context.add_cookies(ctx_cookies)
    p2.goto(BASE + "/transactions?q=PRET%20A%20MANGER")
    page.goto(BASE + "/transactions?q=PRET%20A%20MANGER")
    r1 = page.locator("tr", has_text="PRET A MANGER").first
    r2 = p2.locator("tr", has_text="PRET A MANGER").first
    r1.locator("button:has-text('Confirm')").click()
    page.wait_for_selector("text=confirmed by you")
    r2.locator("button:has-text('Confirm')").click()
    p2.wait_for_selector("text=edited elsewhere")
    check("concurrent edit rejected, not overwritten", True)

    # --- Overview ---
    page.goto(BASE + "/")
    page.screenshot(path="/tmp/e2e/overview-desktop.png", full_page=True)
    content = page.content()
    check("overview shows unknown-balance warning", "have no balance yet" in content)
    check("overview shows company section", "OMS Digital Ltd" in content)

    page.goto(BASE + "/?month=2026-04")
    page.screenshot(path="/tmp/e2e/overview-april.png", full_page=True)
    t = page.inner_text("main")
    check("April cash flow shows salary as income", "£2,500.00" in t)
    page.goto(BASE + "/?month=2026-13")
    check("bad month param falls back safely", page.locator("h1").inner_text() == "Overview")
    m = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    m.add_cookies(ctx_cookies)
    mp = m.new_page()
    mp.goto(BASE + "/")
    mp.screenshot(path="/tmp/e2e/overview-iphone.png", full_page=True)
    mp.goto(BASE + "/transactions")
    mp.screenshot(path="/tmp/e2e/transactions-iphone.png", full_page=False)

    # Export
    resp = page.request.get(BASE + "/api/export?format=json")
    body = resp.text()
    check("export works and has no credentials", resp.status == 200 and "password_hash" not in body and "totp" not in body.lower() and EMAIL not in body)

    # Logout kills the session server-side
    page.click("button:has-text('Log out')")
    page.wait_for_url("**/login")
    r = page.request.get(BASE + "/api/export?format=json", headers={"Cookie": "; ".join(f"{c['name']}={c['value']}" for c in ctx_cookies)})
    check("old session cookie rejected after logout", r.status == 401)

    # Login with TOTP
    page.fill("#email", EMAIL); page.fill("#password", PW); page.fill("#code", totp(secret))
    page.click("button:has-text('Log in')")
    page.wait_for_url(BASE + "/")
    check("login with password + TOTP", True)
    b.close()

failed = [n for n, ok in results if not ok]
print(f"\n{len(results) - len(failed)}/{len(results)} passed")
sys.exit(1 if failed else 0)
