#!/usr/bin/env python3
"""End-to-end tests for the SQL workflow helper: needs MariaDB on 127.0.0.1:3307 (user tester, db shop)."""
import json, os, subprocess, sys, tempfile, time, urllib.request, sqlite3, shutil

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HELPER = os.path.join(ROOT, "dist/SQL/bin/helper.mjs")
T = tempfile.mkdtemp()
env = dict(os.environ, SQLA_DATA=f"{T}/data", SQLA_WB=f"{ROOT}/test/connections.xml", SQLA_KEYFILE=f"{T}/keys.json",
           SQLA_NO_PB="1", SQLA_DOWNLOADS=T, SQLA_SSH=f"{ROOT}/test/fake-ssh.mjs", FAKE_SSH_LOG=f"{T}/ssh.log", NODE_NO_WARNINGS="1", SQLA_BEAT_MS="4000")
json.dump({"Mysql@127.0.0.1:3307|tester": "p\"w'd!", "Mysql@127.0.0.1:3307@bastion.test:2222|tester": "p\"w'd!", "Mysql@localhost|tester": "p\"w'd!"}, open(f"{T}/keys.json", "w"))
n = 0
def ok(cond, msg):
    global n
    if not cond: print("FAIL:", msg); sys.exit(1)
    n += 1
def node(*a):
    return subprocess.run(["node", HELPER, *a], env=env, capture_output=True, text=True, timeout=30).stdout

print("1 start: helper comes up, web view gets a tokenised 127.0.0.1 address")
o = json.loads(node("start", "orders jane@example.com"))
src = o["update"]["ids"]["webview"]["src"]
ok(src.startswith("http://127.0.0.1:") and "t=" in src and "q=orders%20jane%40example.com" in src, src)
st = json.load(open(f"{T}/data/helper.json")); PORT, TOK = st["port"], st["token"]
ok(oct(os.stat(f"{T}/data/helper.json").st_mode)[-3:] == "600", "state file is private")
o2 = json.loads(node("start")); ok(f":{PORT}/" in o2["update"]["ids"]["webview"]["src"], "second start reuses the running helper")

def call(name, body=None, token=TOK, host=None):
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}/api/{name}", data=json.dumps(body or {}).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "X-Token": token, **({"Host": host} if host else {})})
    try:
        with urllib.request.urlopen(req, timeout=30) as r: return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        b = e.read()
        try: return e.code, json.loads(b or b"{}")
        except ValueError: return e.code, {"raw": b.decode()}

print("2 security: token and host checks, static files served")
ok(call("state", token="nope")[0] == 403, "wrong token refused")
ok(call("state", host="evil.example:80")[0] == 403, "foreign Host header refused (DNS rebinding)")
ok(call("nosuch")[0] == 404, "unknown api")
html = urllib.request.urlopen(f"http://127.0.0.1:{PORT}/").read().decode(); ok("app.js" in html, "index served")
ok(len(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/app.js").read()) > 100000, "app.js served")

print("3 Workbench import: direct + SSH connections, socket-only skipped, names unescaped")
s, st = call("state"); conns = {c["name"]: c for c in st["conns"]}
ok(set(conns) == {"Shop & Co direct", "Shop via SSH", "Broken tunnel", "Local socket"}, list(conns))
ok(conns["Local socket"]["detail"] == "shop · socket" and conns["Local socket"]["form"] is None if "form" in conns["Local socket"] else True, conns["Local socket"])
ok(conns["Shop via SSH"]["ssh"] and not conns["Shop & Co direct"]["ssh"] and conns["Shop & Co direct"]["detail"] == "shop", conns)
ok(all(not c["allowWrite"] for c in st["conns"]), "read-only by default")
D, SSHC, BAD = conns["Shop & Co direct"]["id"], conns["Shop via SSH"]["id"], conns["Broken tunnel"]["id"]

print("4 schema for autocomplete")
s, r = call("schema", {"conn": D}); ok(s == 200 and r["schema"]["customers"][:2] == ["id", "email"] and r["tables"] == 3, r)

print("4b schema tree: databases (system ones hidden, default first), tables with columns and keys")
s, r = call("tree", {"conn": D}); names = [d["name"] for d in r["databases"]]
ok(names[:2] == ["shop", "reporting"] and r["databases"][0]["current"] and not {"mysql", "sys", "information_schema", "performance_schema"} & set(names), r)
s, r = call("tree", {"conn": D, "db": "shop"}); t = {x["name"]: x for x in r["tables"]}
ok(set(t) == {"customers", "orders", "v_big"} and t["v_big"]["view"] and not t["orders"]["view"] and t["customers"]["columns"][0] == {"name": "id", "type": "int(11)", "key": "PRI", "nullable": False} and t["customers"]["columns"][1]["nullable"], t["customers"])
print("5 run: selects, types, limit, multiple statements, quotes/comments in the splitter")
s, r = call("run", {"conn": D, "sql": "-- a; comment\nSELECT id, email, note, data, created_at FROM customers ORDER BY id; select 'x;y' as v, \"q;\" as w # tail;\n; SELECT big, total FROM orders ORDER BY id"})
ok(s == 200 and not r["error"] and len(r["results"]) == 3, r)
a, b, c = r["results"]
ok(a["columns"] == ["id", "email", "note", "data", "created_at"] and a["rows"][0] == [1, "jane@example.com", "hi; there", "0xdeadbeef", "2026-01-02 10:00:00"] and a["rows"][1][2] is None, a["rows"])
ok(b["rows"] == [["x;y", "q;"]], b)
ok(c["rows"][0] == ["9007199254740993", "19.95"], c["rows"])
call("settings", {"limit": 1})
s, r = call("run", {"conn": D, "sql": "select * from customers"}); ok(r["results"][0]["truncated"] and len(r["results"][0]["rows"]) == 1, r)
s, r = call("run", {"conn": D, "sql": "select * from customers limit 5"}); ok(not r["results"][0]["truncated"] and len(r["results"][0]["rows"]) == 2, "own LIMIT kept")
call("settings", {"limit": 500})
s, r = call("run", {"conn": D, "sql": "select nope from customers"}); ok(s == 200 and "nope" in r["error"], r)

print("6 read-only: writes blocked by the workflow and by the database session")
for q in ["UPDATE customers SET country='DE'", "delete from orders", "/* x */ insert into orders values (9,1,1,1)", "DROP TABLE orders", "CREATE TABLE x(a int)", "SET @a = 1",
          "SELECT * FROM customers INTO OUTFILE '/tmp/x.csv'", "select load_file('/etc/passwd')", "SELECT * FROM orders WHERE id=1 FOR UPDATE", "select * from orders lock in share mode", "select sleep(5)", "SELECT GET_LOCK('a', 1)"]:
    s, r = call("run", {"conn": D, "sql": q}); ok(s == 403 and r.get("code") == "readonly", (q, s, r))
s, r = call("run", {"conn": D, "sql": "select 'for update; into outfile x' as t -- load_file(\nfrom customers limit 1"})
ok(s == 200 and r["results"][0]["rows"] == [["for update; into outfile x"]], ("keywords inside strings and comments are fine", r))
s, r = call("run", {"conn": D, "sql": "select @@session.tx_read_only as ro"})
ok(s == 200 and str(r["results"][0]["rows"][0][0]) == "1", ("the database session itself is read-only", r))
s, r = call("run", {"conn": D, "sql": "select country from customers where id=1"}); ok(r["results"][0]["rows"] == [["NL"]], "nothing changed")

print("7 unlock writes: confirmation first, then it runs")
s, st = call("setWrite", {"conn": D, "allowWrite": True}); ok([c for c in st["conns"] if c["id"] == D][0]["allowWrite"], "unlocked")
s, r = call("run", {"conn": D, "sql": "select 1; UPDATE customers SET country='DE' WHERE id=2"})
ok(s == 200 and r.get("needConfirm") and r["statements"] == ["UPDATE customers SET country='DE' WHERE id=2"], r)
s, r = call("run", {"conn": D, "sql": "UPDATE customers SET country='DE' WHERE id=2", "confirm": True}); ok(r["results"][0]["affected"] == 1, r)
call("setWrite", {"conn": D, "allowWrite": False})
s, r = call("run", {"conn": D, "sql": "UPDATE customers SET country='BE' WHERE id=2", "confirm": True}); ok(s == 403, "locked again, confirm flag alone doesn't help")

print("8 SSH tunnel: ssh args from Workbench, password asked when the Keychain has none")
s, r = call("run", {"conn": SSHC, "sql": "select 1"})
ok(s == 200 and r["results"][0]["rows"] == [[1]], ("Workbench stores the password per hostIdentifier", r))
args = open(f"{T}/ssh.log").read()
ok("-L 127.0.0.1:" in args and ":127.0.0.1:3307" in args and "-p 2222 clay@bastion.test" in args and f"-i {os.path.expanduser('~')}/.ssh/id_test" in args and "BatchMode=yes" in args, args)
s, r = call("run", {"conn": BAD, "sql": "select 1"}); ok(s == 401 and r["code"] == "password", r)
s, _ = call("password", {"conn": BAD, "password": "p\"w'd!"})
ok(json.load(open(f"{T}/keys.json")).get(f"AlfredSQL|{BAD}") == "p\"w'd!", "stored under AlfredSQL")
s, r = call("run", {"conn": BAD, "sql": "select 1"}); ok(s == 200 and "SSH tunnel failed" in r["error"] and "resolve hostname" in r["error"], r)

print("9 SQLite: add file, read-only by default, schema, writes after unlock")
db = f"{T}/app.db"; con = sqlite3.connect(db); con.executescript("create table notes(id integer primary key, body text, n real); insert into notes(body,n) values ('a',1.5),(NULL,2);"); con.commit(); con.close()
s, st = call("saveConn", {"engine": "sqlite", "file": db, "name": "Notes"}); SQ = st["saved"]
ok(s == 200, st)
s, r = call("schema", {"conn": SQ}); ok(r["schema"] == {"notes": ["id", "body", "n"]}, r)
s, r = call("tree", {"conn": SQ}); ok(r["databases"] == [{"name": "main", "current": True}], r)
s, r = call("tree", {"conn": SQ, "db": "main"}); ok(r["tables"][0]["name"] == "notes" and r["tables"][0]["columns"][0] == {"name": "id", "type": "integer", "key": "PRI", "nullable": True}, r)
s, r = call("run", {"conn": SQ, "sql": "select * from notes order by id"}); ok(r["results"][0]["rows"] == [[1, "a", 1.5], [2, None, 2]], r)
s, r = call("run", {"conn": SQ, "sql": "insert into notes(body) values ('x')"}); ok(s == 403, "sqlite locked")
s, r = call("run", {"conn": SQ, "sql": "PRAGMA user_version = 3"}); ok(s == 200 and r["error"] and "readonly" in r["error"].lower(), ("PRAGMA blocked by read-only file", r))
call("setWrite", {"conn": SQ, "allowWrite": True})
s, r = call("run", {"conn": SQ, "sql": "insert into notes(body) values ('x')", "confirm": True}); ok(r["results"][0]["affected"] == 1, r)
ok(call("saveConn", {"engine": "sqlite", "file": f"{T}/missing.db"})[0] == 400, "missing file refused")
s, r = call("run", {"conn": SQ, "sql": "select body from notes where body = {b} or id = {id}", "params": {"b": "x' OR '1'='1", "id": "1"}})
ok(r["results"][0]["rows"] == [["a"]], ("sqlite params are bound", r))

print("9b placeholders are bound by the driver (no SQL injection), history keeps {name} only")
s, r = call("run", {"conn": D, "sql": "select email from customers where email = {email}", "params": {"email": "x' OR '1'='1"}})
ok(s == 200 and r["results"][0]["rows"] == [], ("injection attempt matches nothing", r))
s, r = call("run", {"conn": D, "sql": "select email from customers where id = {id} and email = {email}", "params": {"id": "1", "email": "jane@example.com"}})
ok(r["results"][0]["rows"] == [["jane@example.com"]], r)
s, r = call("run", {"conn": D, "sql": "select '{email}' as literal, email from customers where id = {id}", "params": {"id": "2"}})
ok(r["results"][0]["rows"] == [["{email}", "tom@example.com"]], ("placeholders inside quotes stay text", r))
s, r = call("run", {"conn": D, "sql": "select * from customers where email = {email}", "params": {}})
ok(s == 400 and r["code"] == "param" and r["param"] == "email", r)
h = call("state")[1]["history"]
ok(h[1]["sql"].endswith("email = {email}") and "jane@example.com" not in json.dumps(h[:3]), ("values are not stored", h[:2]))

print("9c log and history carry no data from error messages")
call("run", {"conn": D, "sql": "select secretcolumn_xyz from customers"})
ok("secretcolumn_xyz" not in open(f"{T}/data/sql.log").read(), "no SQL error text in the log")
ok(call("state")[1]["history"][0]["error"] == "error", "history marks the error without its text")

print("9d manual connections: TLS modes, socket, test and edit, SSH password through askpass")
base = {"engine": "mysql", "host": "127.0.0.1", "port": "3307", "user": "tester", "password": "p\"w'd!", "database": "shop"}
s, r = call("testConn", {**base, "tlsMode": "require"}); ok(s == 200 and r["transport"] == "tls" and "MariaDB" in r["version"], r)
s, r = call("testConn", {**base, "tlsMode": "verify"}); ok(s == 400 and "could not be verified" in r["error"], ("self-signed without CA fails verification", r))
s, r = call("testConn", {**base, "tlsMode": "verify", "ca": "/tmp/mdbcert.pem"}); ok(s == 200 and r["transport"] == "tls-verified", r)
s, r = call("testConn", {**base, "host": "localhost", "tlsMode": "verify", "ca": "/tmp/mdbcert.pem"}); ok(s == 200 and r["transport"] == "tls-verified", ("hostname checked against the certificate", r))
s, r = call("testConn", {**base, "tlsMode": "off"}); ok(r["transport"] == "local", r)
s, r = call("testConn", {**base, "password": "wrong"}); ok(s == 400 and "Access denied" in r["error"], r)
s, r = call("testConn", {**base, "host": "/tmp/mdb.sock"}); ok(s == 200 and r["transport"] == "local", ("socket", r))
s, r = call("testConn", {**base, "host": "bad host;rm"}); ok(s == 400, "host validated")
s, st = call("saveConn", {**base, "name": "Manual TLS", "tlsMode": "verify", "ca": "/tmp/mdbcert.pem"}); M = st["saved"]
mc = [c for c in st["conns"] if c["id"] == M][0]
ok(mc["form"]["hasPassword"] and mc["form"]["tlsMode"] == "verify" and "password" not in json.dumps(mc["form"]).replace("hasPassword", "").replace("hasSshPassword", ""), mc)
s, r = call("schema", {"conn": M}); ok(r["transport"] == "tls-verified", r)
s, st = call("saveConn", {**mc["form"], "id": M, "name": "Manual renamed", "password": ""}); ok([c for c in st["conns"] if c["id"] == M][0]["name"] == "Manual renamed", "edited")
s, r = call("run", {"conn": M, "sql": "select 1"}); ok(r["results"][0]["rows"] == [[1]], ("blank password kept the stored one", r))
s, st = call("saveConn", {**base, "name": "Via password SSH", "tlsMode": "prefer", "sshHost": "pw.test:2200", "sshUser": "clay"}); P = st["saved"]
s, r = call("schema", {"conn": P}); ok(s == 401 and r["code"] == "sshpassword", r)
call("sshPassword", {"conn": P, "password": "sshpw"})
s, r = call("schema", {"conn": P}); ok(s == 200 and r["transport"] == "ssh", r)
sl = open(f"{T}/ssh.log").read()
ok("askpass result: correct nonce=one-time hostkey-question=refused" in sl and "sshpw" not in sl and "BatchMode=no" in sl, sl[-600:])
ok(json.load(open(f"{T}/keys.json")).get(f"AlfredSQL|{P}:ssh") == "sshpw", "ssh password in the keychain")

print("9e window closed: tunnels and connections close (heartbeat and bye)")
call("run", {"conn": SSHC, "sql": "select 1"})
time.sleep(6)
lg = open(f"{T}/data/sql.log").read(); ok("window no longer open" in lg, lg[-300:]); time.sleep(1)
pids = subprocess.run(["pgrep", "-f", "fake-ssh.mjs"], capture_output=True, text=True).stdout.split()
ok(not pids, f"no tunnel processes left: {pids}")
call("run", {"conn": D, "sql": "select 1"}); call("bye"); ok("window closed" in open(f"{T}/data/sql.log").read(), "bye closes")

print("10 history, saved queries, draft, copy, export")
s, st = call("state"); h = st["history"]
ok(any(x["conn"] == SQ and x["rows"] == 1 for x in h) and any(x.get("error") for x in h), h[:3])
call("save", {"name": "Orders for customer", "conn": D, "sql": "select * from orders where customer_id = {id}"})
call("save", {"name": "orders for customer", "conn": D, "sql": "select 2"}); s, st = call("state")
ok(len(st["saved"]) == 1 and st["saved"][0]["sql"] == "select 2", "same name replaces")
call("unsave", {"name": "orders for customer"}); ok(call("state")[1]["saved"] == [], "unsave")
call("draft", {"sql": "select 42"}); ok(call("state")[1]["draft"] == "select 42", "draft kept")
call("copy", {"text": "a\tb"}); ok(open(f"{T}/data/clipboard.test").read() == "a\tb", "copy")
s, r = call("export", {"columns": ["a", "b"], "rows": [[1, 'x,"y"'], [None, "z"]], "name": "Shop & Co"})
ok(open(r["file"], encoding="utf-8-sig", newline="").read() == 'a,b\r\n1,"x,""y"""\r\n,z\r\n' and "Shop_Co" in r["file"], r)
call("clearHistory"); ok(call("state")[1]["history"] == [], "history cleared")
call("settings", {"history": "off"}); call("run", {"conn": D, "sql": "select 123"}); ok(call("state")[1]["history"] == [] and open(f"{T}/data/history.jsonl").read() == "", "history off")
call("settings", {"history": "30"}); call("run", {"conn": D, "sql": "select 1234"}); ok(len(call("state")[1]["history"]) == 1, "history back on (30 days)")
ok("p\"w'd" not in open(f"{T}/data/sql.log").read(), "no password in the log")

print("11 Alfred: /__close finishes the window; other navigation is ignored")
ok(json.loads(node("nav", f"http://127.0.0.1:{PORT}/__close")) == {"finish": {}}, "close")
ok(json.loads(node("nav", f"http://127.0.0.1:{PORT}/?t=x")) == {}, "normal page")

node("stop"); time.sleep(0.5)
print(f"ALL PASS ({n} checks)")
