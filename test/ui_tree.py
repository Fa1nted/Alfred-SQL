import json, os, subprocess, tempfile, time
from playwright.sync_api import sync_playwright
ROOT="/home/claude/sqlflow"; T=tempfile.mkdtemp()
env=dict(os.environ, SQLA_DATA=f"{T}/data", SQLA_WB=f"{ROOT}/test/connections.xml", SQLA_KEYFILE=f"{T}/keys.json", SQLA_NO_PB="1", NODE_NO_WARNINGS="1")
json.dump({"Mysql@127.0.0.1:3307|tester": "p\"w'd!"}, open(f"{T}/keys.json","w"))
H=f"{ROOT}/dist/SQL/bin/helper.mjs"
src=json.loads(subprocess.run(["node",H,"start"],env=env,capture_output=True,text=True).stdout)["update"]["ids"]["webview"]["src"]
errs=[]
with sync_playwright() as p:
    b=p.chromium.launch(); pg=b.new_page(viewport={"width":1180,"height":760}, color_scheme="dark", bypass_csp=True)
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(src); pg.wait_for_selector('li.tr.tb')
    print("tab on:", pg.inner_text(".seg .on"), "| rows:", pg.locator("#list li.tr").all_inner_texts()[:6])
    pg.click('li.tr.tb[data-t="customers"] .lbl'); time.sleep(0.2)
    print("columns:", pg.locator('li.tr.col[data-t="customers"]').all_inner_texts()[:3])
    pg.click(".cm-content"); pg.keyboard.press("Control+a"); pg.keyboard.type("select  from x")
    for _ in range(7): pg.keyboard.press("ArrowLeft")
    pg.dblclick('li.tr.col[data-c="email"] .lbl'); time.sleep(0.2); print("insert column:", pg.inner_text(".cm-content"))
    pg.click('li.tr.db[data-db="reporting"] .lbl'); pg.wait_for_selector('li.tr.tb[data-db="reporting"]')
    pg.dblclick('li.tr.tb[data-db="reporting"] .lbl'); time.sleep(0.2); print("insert other-db table:", pg.inner_text(".cm-content"))
    pg.hover('li.tr.tb[data-t="orders"]'); pg.click('li.tr.tb[data-t="orders"] .act'); pg.wait_for_function("document.querySelector('#resInfo').textContent.includes('rows')")
    print("rows button:", pg.inner_text(".cm-content"), "|", pg.inner_text("#resInfo"))
    pg.click("#search"); pg.keyboard.type("revenue"); time.sleep(0.2); print("filter:", pg.locator("#list li.tr").all_inner_texts())
    pg.fill("#search", ""); pg.click('li.tr.tb[data-t="customers"] .lbl'); pg.click('li.tr.tb[data-t="customers"] .lbl')
    pg.screenshot(path="/tmp/ui-tree.png")
    b.close()
subprocess.run(["node",H,"stop"],env=env); print("errors:", errs)
