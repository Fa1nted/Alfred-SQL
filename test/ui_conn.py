import json, os, subprocess, tempfile, time
from playwright.sync_api import sync_playwright
ROOT="/home/claude/sqlflow"; T=tempfile.mkdtemp()
env=dict(os.environ, SQLA_DATA=f"{T}/data", SQLA_WB=f"{T}/none.xml", SQLA_KEYFILE=f"{T}/keys.json", SQLA_NO_PB="1", NODE_NO_WARNINGS="1")
json.dump({}, open(f"{T}/keys.json","w"))
H=f"{ROOT}/dist/SQL/bin/helper.mjs"
src=json.loads(subprocess.run(["node",H,"start"],env=env,capture_output=True,text=True).stdout)["update"]["ids"]["webview"]["src"]
errs=[]
with sync_playwright() as p:
    b=p.chromium.launch(); pg=b.new_page(viewport={"width":1180,"height":760}, color_scheme="dark", bypass_csp=True)
    pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: m.type == "error" and "403" not in m.text and errs.append(m.text))
    pg.goto(src); pg.wait_for_selector(".card h2")  # no connections: settings opens
    print("first open:", pg.inner_text(".card h2"))
    pg.click("#addConn"); pg.wait_for_selector("#cf-url")
    pg.fill("#cf-url", "mysql://tester:p%22w'd!@127.0.0.1:3307/shop?ssl-mode=VERIFY_IDENTITY&ssl-ca=/tmp/mdbcert.pem"); pg.dispatch_event("#cf-url", "input"); time.sleep(0.3)
    vals = {k: pg.input_value(f"#cf-{k}") for k in ["host","port","user","password","database","ca"]}; vals["tls"] = pg.input_value("#cf-tlsMode")
    print("parsed:", vals)
    pg.fill("#cf-name", "Shop TLS")
    pg.click('[data-a="test"]'); pg.wait_for_function("document.querySelector('#cf-msg').textContent.startsWith('Connected') || document.querySelector('#cf-msg').textContent.length > 12 && !document.querySelector('#cf-msg').textContent.startsWith('Connecting')")
    print("test:", pg.inner_text("#cf-msg"))
    pg.screenshot(path="/tmp/ui-connform.png")
    pg.click('[data-a="save"]'); pg.wait_for_selector("#addConn"); print("saved, list:", pg.locator(".conns li .nm").all_inner_texts())
    pg.click('[data-a="done"]'); pg.wait_for_function("document.querySelector('#statusLeft').textContent.includes('Encrypted')")
    print("status:", pg.inner_text("#statusLeft"))
    pg.click("#settingsBtn"); pg.click("[data-ed]"); pg.wait_for_selector("#cf-host"); print("edit form host:", pg.input_value("#cf-host"), "| password field empty:", pg.input_value("#cf-password") == "", "| label:", pg.inner_text("label:has(+ #cf-password)"))
    pg.click('[data-a="back"]'); pg.click('[data-a="done"]')
    # placeholder run through bound params
    pg.click(".cm-content"); pg.keyboard.press("Control+a"); pg.keyboard.type("select email from customers where email = {email}")
    pg.fill("#params input", "x' OR '1'='1"); pg.keyboard.press("Enter"); pg.wait_for_function("document.querySelector('#resInfo').textContent.includes('rows')")
    print("injection attempt:", pg.inner_text("#resInfo"))
    b.close()
subprocess.run(["node",H,"stop"],env=env); print("errors:", errs)
