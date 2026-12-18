import json, os, subprocess, tempfile, time, sys
from playwright.sync_api import sync_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
T = tempfile.mkdtemp()
env = dict(os.environ, SQLA_DATA=f"{T}/data", SQLA_WB=f"{ROOT}/test/connections.xml", SQLA_KEYFILE=f"{T}/keys.json", SQLA_NO_PB="1", SQLA_DOWNLOADS=T, SQLA_SSH=f"{ROOT}/test/fake-ssh.mjs", FAKE_SSH_LOG=f"{T}/ssh.log", NODE_NO_WARNINGS="1")
json.dump({"Mysql@127.0.0.1:3307|tester": "p\"w'd!"}, open(f"{T}/keys.json", "w"))
H = os.path.join(ROOT, "dist/SQL/bin/helper.mjs")
os.makedirs(f"{T}/data", exist_ok=True)
json.dump([{"name": "Orders for customer", "conn": None, "sql": "-- Orders for customer\nSELECT o.id, o.total, o.big FROM orders o JOIN customers c ON c.id = o.customer_id WHERE c.email = {email} ORDER BY o.id", "ts": 1}], open(f"{T}/data/saved.json", "w"))
src = json.loads(subprocess.run(["node", H, "start", "orders jane@example.com"], env=env, capture_output=True, text=True).stdout)["update"]["ids"]["webview"]["src"]
errs = []
with sync_playwright() as p:
    b = p.chromium.launch(); pg = b.new_page(viewport={"width": 1180, "height": 760}, color_scheme=sys.argv[1] if len(sys.argv) > 1 else "dark", bypass_csp=True)
    pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("response", lambda r: r.status >= 400 and errs.append(f"{r.status} {r.url}")); pg.on("console", lambda m: m.type == "error" and errs.append(m.text))
    pg.goto(src); pg.wait_for_selector("table", timeout=10000)
    print("saved query via Alfred argument ran:", pg.inner_text("#resInfo"), "| params:", pg.input_value("#params input"))
    print("connections:", pg.eval_on_selector_all("#connSel option", "o => o.map(x => x.textContent)"))
    print("schema:", pg.inner_text("#schemaInfo"))
    pg.screenshot(path="/tmp/ui-saved.png")
    # type a new query and run with Ctrl+Enter (Mod on Linux)
    pg.click(".cm-content"); pg.keyboard.press("Control+a"); pg.keyboard.type("select id, email, note, data from customers order by id")
    pg.keyboard.press("Control+Enter"); pg.wait_for_function("document.querySelector('#resInfo').textContent.includes('2 rows')")
    print("run:", pg.inner_text("#resInfo"), "| null cells:", pg.locator("td.null").count())
    # write blocked
    pg.keyboard.press("Control+a"); pg.keyboard.type("update customers set country='DE'"); pg.keyboard.press("Control+Enter"); pg.wait_for_selector(".msg.err")
    print("blocked:", pg.inner_text(".msg.err")[:90])
    # format
    pg.keyboard.press("Control+a"); pg.keyboard.type("select a,b from t where x={id} and y='q'"); pg.keyboard.press("Shift+Control+f"); time.sleep(0.3)
    print("formatted:", pg.inner_text(".cm-content").replace("\n", " / "))
    # autocomplete popup
    pg.keyboard.press("Control+a"); pg.keyboard.type("select * from cust"); time.sleep(0.8)
    print("autocomplete:", pg.locator(".cm-tooltip-autocomplete li").all_inner_texts()[:4])
    pg.keyboard.press("Escape")
    # settings: allow writes, then confirm dialog
    pg.click("#settingsBtn"); pg.wait_for_selector(".conns")
    pg.screenshot(path="/tmp/ui-settings.png")
    pg.locator("[data-w]").first.check(); time.sleep(0.5); pg.click('[data-a="done"]')
    print("badge:", pg.inner_text("#modeBadge"))
    pg.click(".cm-content"); pg.keyboard.press("Control+a"); pg.keyboard.type("update customers set country='DE' where id=2"); pg.keyboard.press("Control+Enter")
    pg.wait_for_selector(".card h2"); print("confirm:", pg.inner_text(".card h2")); pg.screenshot(path="/tmp/ui-confirm.png")
    pg.click('[data-a="yes"]'); pg.wait_for_selector(".msg.ok"); print("after confirm:", pg.inner_text(".msg.ok"))
    pg.click("#tabHist"); print("history items:", pg.locator("#list li[data-i]").count())
    pg.click(".cm-content"); pg.keyboard.press("Control+a"); pg.keyboard.type("select id, email, country, created_at from customers order by id"); pg.keyboard.press("Control+Enter"); pg.wait_for_function("document.querySelector('#resInfo').textContent.includes('2 rows')")
    pg.screenshot(path="/tmp/ui-main.png")
    b.close()
subprocess.run(["node", H, "stop"], env=env)
print("JS errors:", errs)
