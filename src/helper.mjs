// Alfred SQL: the local helper behind the editor window.
// Alfred runs `helper start` when the window opens; that makes sure the helper server runs (127.0.0.1 only,
// random port, random token, stops after 15 idle minutes) and points the window's web view at it.
// The page talks to the server over /api/*. Databases: MySQL / MariaDB (mysql2) and SQLite (node:sqlite).
import { createServer } from "node:http";
import net from "node:net";
import tls from "node:tls";
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { join, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";

const VERSION = "1.2.1";
const SELF = fileURLToPath(import.meta.url);
const WEB = join(dirname(SELF), "..", "web");
const HOME = homedir();
const DATA = process.env.SQLA_DATA || join(HOME, "Library/Application Support/AlfredSQL");
const WB_FILE = process.env.SQLA_WB || join(HOME, "Library/Application Support/MySQL/Workbench/connections.xml");
const F = { state: join(DATA, "helper.json"), log: join(DATA, "sql.log"), settings: join(DATA, "settings.json"), history: join(DATA, "history.jsonl"), saved: join(DATA, "saved.json") };
const KEYFILE = process.env.SQLA_KEYFILE; // tests: passwords in a JSON file instead of the Keychain
const IDLE_MS = Number(process.env.SQLA_IDLE_MS || 5 * 60e3); // helper stops after this long without requests
const BEAT_MS = Number(process.env.SQLA_BEAT_MS || 45e3); // no heartbeat from the window this long: close tunnels and connections
const ASKPASS = join(dirname(SELF), "askpass");
mkdirSync(DATA, { recursive: true, mode: 0o700 });

const log = (m) => { try { appendFileSync(F.log, `${new Date().toISOString()} ${m}\n`, { mode: 0o600 }); } catch {} };
const readJSON = (f, d) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return d; } };
const writeJSON = (f, v) => writeFileSync(f, JSON.stringify(v, null, 2), { mode: 0o600 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const expand = (p) => (p || "").replace(/^~(?=\/|$)/, HOME);

// ───────────── settings ─────────────
const defaults = { limit: 500, timeout: 30, history: "all", conns: {}, extra: [], order: [], last: "" };
const settings = () => ({ ...defaults, ...readJSON(F.settings, {}) });
const saveSettings = (s) => writeJSON(F.settings, s);

// ───────────── Keychain ─────────────
const keychainGet = (service, account) => {
  if (KEYFILE) return readJSON(KEYFILE, {})[`${service}|${account}`] ?? null;
  const r = spawnSync("/usr/bin/security", ["find-generic-password", "-s", service, "-a", account, "-w"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.replace(/\n$/, "") : null;
};
const keychainSet = (service, account, secret) => {
  if (KEYFILE) { const k = readJSON(KEYFILE, {}); k[`${service}|${account}`] = secret; writeJSON(KEYFILE, k); return; }
  // -i reads the command from stdin, so the password never appears in a process list.
  if (!/^[\w.:-]+$/.test(service + account)) throw new Error("bad keychain name");
  spawnSync("/usr/bin/security", ["-i"], { input: `add-generic-password -U -s ${service} -a ${account} -X ${Buffer.from(secret).toString("hex")}\n`, encoding: "utf8" });
};

// ───────────── MySQL Workbench connections (GRT XML) ─────────────
const parseGrt = (xml) => {
  // Tiny parser for Workbench's connections.xml: nested <value> / <link> elements with key/type attributes.
  const re = /<(\/?)(value|link|data)\b([^>]*?)(\/?)>|([^<]+)/g;
  const attrs = (s) => Object.fromEntries([...s.matchAll(/(\w[\w-]*)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  const root = { kids: [] }; const stack = [root]; let m;
  while ((m = re.exec(xml))) {
    const [, close, tag, a, self, text] = m;
    const top = stack[stack.length - 1];
    if (text !== undefined) { if (top !== root) top.text = (top.text || "") + unesc(text); continue; }
    if (close) { if (stack.length > 1) stack.pop(); continue; }
    const node = { tag, ...attrs(a), kids: [] };
    top.kids.push(node);
    if (!self) stack.push(node);
  }
  return root.kids;
};
const tlsFromWorkbench = (p) => {
  // Workbench "Use SSL": 0 no, 1 if available (default), 2 require, 3 require + verify CA, 4 require + verify identity
  const n = p.useSSL === "" || p.useSSL === undefined ? 1 : Number(p.useSSL);
  return { mode: n === 0 ? "off" : n === 2 ? "require" : n >= 3 ? "verify" : "prefer", ca: expand(p.sslCA), cert: expand(p.sslCert), key: expand(p.sslKey) };
};
const workbenchConns = () => {
  let xml; try { xml = readFileSync(WB_FILE, "utf8"); } catch { return []; }
  const out = [];
  const walk = (nodes) => { for (const n of nodes) { if (n.tag === "value" && n["struct-name"] === "db.mgmt.Connection" && n.type === "object") out.push(n); walk(n.kids || []); } };
  walk(parseGrt(xml));
  return out.map((n) => {
    const get = (k) => n.kids.find((c) => c.key === k);
    const params = Object.fromEntries((get("parameterValues")?.kids || []).map((c) => [c.key, (c.text || "").trim()]));
    const driver = (get("driver")?.text || "").trim();
    const name = (get("name")?.text || "").trim() || params.hostName;
    const hostIdentifier = (get("hostIdentifier")?.text || "").trim();
    const viaSsh = /sshtun/i.test(driver) || !!params.sshHost;
    const socket = /socket|pipe/i.test(driver) && !viaSsh ? params.socket || "/tmp/mysql.sock" : "";
    const [sshHost, sshPort] = (params.sshHost || "").split(":");
    return {
      id: "wb:" + createHash("sha1").update(`${name}|${hostIdentifier}`).digest("hex").slice(0, 10),
      name, engine: "mysql", source: "Workbench",
      host: socket ? "localhost" : params.hostName || "127.0.0.1", port: Number(params.port || 3306), socket, user: params.userName || "", database: params.schema || "",
      ssh: viaSsh ? { host: sshHost, port: Number(sshPort || 22), user: params.sshUserName || "", keyFile: expand(params.sshKeyFile) } : null,
      keychain: hostIdentifier ? { service: hostIdentifier, account: params.userName || "" } : null,
      sshKeychain: viaSsh ? { service: `ssh@${params.sshHost}`, account: params.sshUserName || "" } : null,
      tls: tlsFromWorkbench(params),
    };
  });
};
const allConns = () => {
  const s = settings();
  const list = [...workbenchConns(), ...s.extra.map((c) => ({ ...c, source: c.engine === "sqlite" ? "SQLite file" : "Added here" }))];
  return list.map((c) => ({ ...c, allowWrite: !!s.conns[c.id]?.allowWrite }));
};
const publicConn = (c) => ({
  id: c.id, name: c.name, engine: c.engine, source: c.source, allowWrite: c.allowWrite,
  detail: c.engine === "sqlite" ? basename(c.file) : `${c.database || "no default database"}${c.ssh ? " · SSH tunnel" : c.socket ? " · socket" : ""}`,
  database: c.database || "", ssh: !!c.ssh, file: c.engine === "sqlite" ? c.file : undefined,
  // Editable fields for connections added here (never any password).
  form: c.source === "Workbench" ? undefined : c.engine === "sqlite" ? { engine: "sqlite", name: c.name, file: c.file } : {
    engine: "mysql", name: c.name, host: c.socket || c.host, port: c.port, user: c.user, database: c.database || "", tlsMode: c.tls?.mode || "prefer", ca: c.tls?.ca || "",
    sshHost: c.ssh ? `${c.ssh.host}${c.ssh.port && c.ssh.port !== 22 ? `:${c.ssh.port}` : ""}` : "", sshUser: c.ssh?.user || "", sshKey: c.ssh?.keyFile || "",
    hasPassword: keychainGet("AlfredSQL", c.id) !== null, hasSshPassword: c.ssh ? keychainGet("AlfredSQL", `${c.id}:ssh`) !== null : false,
  },
});

// ───────────── SQL text helpers ─────────────
/** Walk SQL text, telling the callback whether each character is code or inside a quote/comment. */
const scan = (sql, onCode) => {
  let i = 0, q = null;
  while (i < sql.length) {
    const ch = sql[i], nx = sql[i + 1];
    if (q) {
      if (q === "--" || q === "#") { if (ch === "\n") q = null; }
      else if (q === "/*") { if (ch === "*" && nx === "/") { i++; q = null; } }
      else if (ch === "\\" && q !== "`") i++;
      else if (ch === q) { if (nx === q) i++; else q = null; }
      i++; continue;
    }
    if (ch === "-" && nx === "-") { q = "--"; i += 2; continue; }
    if (ch === "#") { q = "#"; i++; continue; }
    if (ch === "/" && nx === "*") { q = "/*"; i += 2; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { q = ch; i++; continue; }
    const skip = onCode(i, ch);
    i += skip || 1;
  }
};
/** Split on top-level semicolons, ignoring those in quotes and comments. */
export const splitStatements = (sql) => {
  const cuts = [];
  scan(sql, (i, ch) => { if (ch === ";") cuts.push(i); });
  const out = []; let from = 0;
  for (const c of [...cuts, sql.length]) { const part = sql.slice(from, c).trim(); if (stripComments(part).trim()) out.push(part); from = c + 1; }
  return out;
};
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(--|#)[^\n]*/g, " ");
/** The statement's code with quoted text and comments blanked out, for keyword checks. */
const codeOnly = (sql) => { let out = ""; let last = 0; const keep = []; scan(sql, (i) => { keep.push(i); }); const set = new Set(keep); for (let i = 0; i < sql.length; i++) out += set.has(i) ? sql[i] : " "; return out; };
const READ_KW = new Set(["SELECT", "WITH", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "PRAGMA", "VALUES", "TABLE", "HELP", "USE"]);
export const firstWord = (s) => (codeOnly(s).trim().match(/^[(\s]*([A-Za-z]+)/)?.[1] || "").toUpperCase();
/** Read statements that can still write or lock something: blocked while a connection is read-only. */
const READ_TRAPS = [
  [/\binto\s+(outfile|dumpfile)\b/i, "SELECT … INTO OUTFILE writes a file on the database server"],
  [/\bload_file\s*\(/i, "LOAD_FILE() reads files on the database server"],
  [/\bfor\s+(update|share)\b|\block\s+in\s+share\s+mode\b/i, "FOR UPDATE / FOR SHARE locks rows"],
  [/\b(get_lock|release_lock|release_all_locks)\s*\(/i, "lock functions"],
  [/\bsleep\s*\(|\bbenchmark\s*\(/i, "SLEEP() and BENCHMARK() tie up the server"],
];
export const readOnlyProblem = (s) => {
  if (!READ_KW.has(firstWord(s))) return `${firstWord(s) || "This statement"} changes data`;
  const code = codeOnly(s);
  return READ_TRAPS.find(([re]) => re.test(code))?.[1] || null;
};
/** Replace {name} placeholders (outside quotes and comments) with ? and collect the values to bind. */
export const bindParams = (sql, values = {}) => {
  const args = [], spots = [];
  scan(sql, (i) => { const m = /^\{([A-Za-z_]\w*)\}/.exec(sql.slice(i, i + 66)); if (m) { spots.push([i, m[0].length, m[1]]); return m[0].length; } });
  let out = sql;
  for (const [i, len, name] of spots.reverse()) {
    const v = values[name];
    if (v === undefined || v === null || v === "") throw fail(`Fill in {${name}} first`, 400, { code: "param", param: name });
    args.unshift(/^-?\d{1,15}$/.test(String(v)) ? Number(v) : String(v));
    out = out.slice(0, i) + "?" + out.slice(i + len);
  }
  return { sql: out, args };
};
const addLimit = (s, limit) => (["SELECT", "WITH", "VALUES", "TABLE"].includes(firstWord(s)) && !/\blimit\s+(\d+|\?)/i.test(codeOnly(s)) ? { sql: `${s}\nLIMIT ${limit + 1}`, limited: true } : { sql: s, limited: false });
const cell = (v) => {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return v.length <= 32 ? `0x${Buffer.from(v).toString("hex")}` : `<binary, ${v.length} bytes>`;
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) return v.toISOString().replace("T", " ").replace(/\.\d+Z$/, "");
  if (typeof v === "object") return JSON.stringify(v);
  return v;
};

// ───────────── SSH tunnels ─────────────
const free = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });
const portOpen = (port) => new Promise((res) => { const s = net.connect(port, "127.0.0.1"); s.on("connect", () => { s.destroy(); res(true); }); s.on("error", () => res(false)); });
const SSH = process.env.SQLA_SSH || "/usr/bin/ssh";
class NeedPassword extends Error {}
class NeedSshPassword extends Error {}
const askpassNonces = new Map(); // one-time nonce -> secret, handed to ssh's askpass helper
let serverPort = 0;
const sshSecretFor = (c) => keychainGet("AlfredSQL", `${c.id}:ssh`) ?? (c.sshKeychain ? keychainGet(c.sshKeychain.service, c.sshKeychain.account) : null);
const openTunnel = async (c, secretOverride) => {
  const lp = await free();
  const secret = secretOverride ?? sshSecretFor(c);
  const target = `${c.ssh.user ? c.ssh.user + "@" : ""}${c.ssh.host}`;
  const env = { ...process.env };
  const opts = ["-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30", "-o", "ConnectTimeout=10"];
  if (secret !== null && secret !== undefined) {
    // The password goes to ssh through SSH_ASKPASS: a one-time nonce fetched once from this helper, never in argv or env.
    const nonce = randomBytes(24).toString("hex");
    askpassNonces.set(nonce, secret); setTimeout(() => askpassNonces.delete(nonce), 30e3);
    Object.assign(env, { SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: "force", DISPLAY: env.DISPLAY || ":0", SQLA_ASKPASS: `${serverPort}:${nonce}` });
    opts.push("-o", "BatchMode=no", "-o", "NumberOfPasswordPrompts=1");
  } else opts.push("-o", "BatchMode=yes");
  const args = ["-N", ...opts, "-L", `127.0.0.1:${lp}:${c.host}:${c.port}`, ...(c.ssh.keyFile ? ["-i", c.ssh.keyFile] : []), "-p", String(c.ssh.port || 22), target];
  const p = spawn(SSH, args, { stdio: ["ignore", "ignore", "pipe"], env, detached: false });
  let err = ""; p.stderr.on("data", (d) => (err += d)); let exited = false; p.on("exit", () => (exited = true));
  for (let i = 0; i < 150; i++) {
    if (exited) {
      const msg = err.trim().split("\n").pop() || "ssh stopped";
      if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(err)) throw new Error(`SSH doesn't trust ${c.ssh.host} yet (or its key changed). Connect once in Terminal with "ssh -p ${c.ssh.port || 22} ${target}", check the fingerprint and answer yes.`);
      if (/Permission denied/i.test(err)) throw new NeedSshPassword(secret ? "The SSH password was not accepted" : `SSH login to ${c.ssh.host} needs a key or a password`);
      throw new Error(`SSH tunnel failed: ${msg}`);
    }
    if (await portOpen(lp)) { log(`tunnel up for ${c.id}`); return { port: lp, proc: p }; }
    await sleep(100);
  }
  p.kill(); throw new Error("SSH tunnel did not open within 15 seconds");
};

// ───────────── sessions ─────────────
const sessions = new Map(); // id -> { kind, db, tunnel, readOnly, transport }
const closeSession = async (id) => {
  const s = sessions.get(id); if (!s) return; sessions.delete(id);
  try { s.kind === "mysql" ? await s.db.end() : s.db.close(); } catch {}
  try { s.tunnel?.proc.kill(); } catch {}
};
const closeAll = async (why) => { if (sessions.size) log(`closing ${sessions.size} connection(s): ${why}`); for (const id of [...sessions.keys()]) await closeSession(id); };
const passwordFor = (c) => (c.keychain && keychainGet(c.keychain.service, c.keychain.account)) ?? keychainGet("AlfredSQL", c.id);
const open = async (c) => {
  const have = sessions.get(c.id);
  if (have && have.readOnly === !c.allowWrite) return have;
  if (have) await closeSession(c.id);
  const s = await connect(c, {});
  sessions.set(c.id, s);
  if (s.kind === "mysql") s.db.on("error", () => closeSession(c.id));
  return s;
};
/** Open a connection (not cached). `over` can carry a password / SSH password to try without storing them. */
const connect = async (c, over) => {
  if (c.engine === "sqlite") {
    const { DatabaseSync } = await import("node:sqlite").catch(() => { throw new Error("SQLite needs Node.js 22.13 or newer (brew upgrade node)."); });
    if (!existsSync(c.file)) throw new Error(`SQLite file not found: ${c.file}`);
    return { kind: "sqlite", db: new DatabaseSync(c.file, { readOnly: !c.allowWrite }), readOnly: !c.allowWrite, transport: "file" };
  }
  const password = over.password || passwordFor(c);
  if (password === null && !process.env.SQLA_ALLOW_NO_PASSWORD) throw new NeedPassword(`No password found for ${c.name}`);
  const tunnel = c.ssh ? await openTunnel(c, over.sshPassword || undefined) : null;
  try {
    const { db, transport } = await connectMysql(c, tunnel, password);
    await db.query(`SET SESSION TRANSACTION ${c.allowWrite ? "READ WRITE" : "READ ONLY"}`);
    const t = settings().timeout;
    await db.query(`SET SESSION max_execution_time = ${t * 1000}`).catch(() => db.query(`SET SESSION max_statement_time = ${t}`).catch(() => {}));
    return { kind: "mysql", db, tunnel, readOnly: !c.allowWrite, transport };
  } catch (e) { tunnel?.proc.kill(); throw e; }
};
/** Like MySQL's own clients: TLS when the server offers it ("prefer"), or required, or required and verified.
 *  MySQL 8's caching_sha2_password needs the server's RSA key on a plain connection; we only fetch it when the
 *  hop is already private (an SSH tunnel, a socket or this Mac), so nobody on the network can swap the key. */
const connectMysql = async (c, tunnel, password) => {
  const base = {
    ...(c.socket ? { socketPath: c.socket } : { host: tunnel ? "127.0.0.1" : c.host, port: tunnel ? tunnel.port : c.port }),
    user: c.user, password: password ?? undefined,
    database: c.database || undefined, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, multipleStatements: false, connectTimeout: 10000,
  };
  const t = c.tls || { mode: "prefer" };
  const read = (f) => { if (!f) return undefined; try { return readFileSync(f); } catch { throw new Error(`Can't read the certificate file ${f}`); } };
  const local = !!c.socket || /^(127\.0\.0\.1|localhost|::1)$/i.test(c.host);
  const private_ = !!tunnel || local;
  if (t.mode !== "off" && !c.socket) {
    const verify = t.mode === "verify";
    const ssl = {
      ca: read(t.ca), cert: read(t.cert), key: read(t.key), rejectUnauthorized: verify,
      ...(verify ? { servername: net.isIP(c.host) ? undefined : c.host, checkServerIdentity: (_h, cert) => tls.checkServerIdentity(c.host, cert) } : {}),
    };
    try {
      const db = await mysql.createConnection({ ...base, ssl });
      log(`connect ${c.id} tls=yes verified=${verify}`);
      return { db, transport: tunnel ? "ssh" : verify ? "tls-verified" : "tls" };
    } catch (e) {
      const noTls = /HANDSHAKE_NO_SSL_SUPPORT|does not support secure connection/i.test(`${e.code} ${e.message}`);
      if (noTls && t.mode !== "prefer") throw new Error(`${c.name} requires TLS, but the server doesn't offer it`);
      if (!noTls) {
        if (/certificate|self.signed|unable to verify|altnames|CERT_/i.test(`${e.code} ${e.message}`)) throw new Error(`The server's TLS certificate could not be verified (${e.code || e.message}). Check the CA file, or use "Required" instead of "Required + verify".`);
        throw e;
      }
    }
  }
  try {
    const db = await mysql.createConnection({ ...base, allowPublicKeyRetrieval: private_ });
    log(`connect ${c.id} tls=no pubkey=${private_}`);
    return { db, transport: tunnel ? "ssh" : local ? "local" : "plain" };
  } catch (e) {
    if (/caching_sha2_password|public key/i.test(e.message)) throw new Error(`${c.name} uses MySQL 8 password authentication and the server offers no TLS, so the password can't be sent safely over the network. Connect through an SSH tunnel, or turn on TLS on the server.`);
    throw e;
  }
};
const runOne = async (s, stmt, limit, params) => {
  const t0 = Date.now();
  const bound = bindParams(stmt, params);
  const { sql, limited } = addLimit(bound.sql, limit);
  if (s.kind === "sqlite") {
    const st = s.db.prepare(sql);
    if (st.columns().length) {
      const columns = st.columns().map((c) => c.name);
      const rows = st.all(...bound.args).map((r) => columns.map((k) => cell(r[k])));
      return pack(columns, rows, limited, limit, t0, stmt);
    }
    const r = st.run(...bound.args);
    return { statement: stmt, affected: Number(r.changes), ms: Date.now() - t0 };
  }
  const opts = { sql, rowsAsArray: true, timeout: settings().timeout * 1000 };
  const [rows, fields] = bound.args.length ? await s.db.execute(opts, bound.args) : await s.db.query(opts);
  if (Array.isArray(fields) && fields.length) return pack(fields.map((f) => f.name), rows.map((r) => r.map(cell)), limited, limit, t0, stmt);
  return { statement: stmt, affected: rows?.affectedRows ?? 0, ms: Date.now() - t0 };
};
const pack = (columns, rows, limited, limit, t0, stmt) => {
  const truncated = limited && rows.length > limit;
  return { statement: stmt, columns, rows: truncated ? rows.slice(0, limit) : rows, truncated, limit, ms: Date.now() - t0 };
};
const schemaFor = async (c) => {
  const s = await open(c);
  const out = {};
  if (s.kind === "sqlite") {
    for (const { name } of s.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all())
      out[name] = s.db.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all().map((r) => r.name);
    return { schema: out, transport: s.transport };
  }
  const [rows] = await s.db.query("SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION LIMIT 20000");
  for (const r of rows) (out[r.TABLE_NAME] ||= []).push(r.COLUMN_NAME);
  return { schema: out, transport: s.transport };
};

// ───────────── history and saved queries ─────────────
const DAY = 864e5;
const history = (n = 300) => {
  const mode = settings().history;
  if (mode === "off") return [];
  let lines = []; try { lines = readFileSync(F.history, "utf8").trim().split("\n").filter(Boolean); } catch {}
  const min = mode === "30" ? Date.now() - 30 * DAY : 0;
  return lines.slice(-n).reverse().map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && x.ts >= min);
};
const rewriteHistory = (items) => writeFileSync(F.history, items.length ? items.reverse().map((x) => JSON.stringify(x)).join("\n") + "\n" : "", { mode: 0o600 });
const addHistory = (e) => {
  const mode = settings().history;
  if (mode === "off") return;
  appendFileSync(F.history, JSON.stringify(e) + "\n", { mode: 0o600 });
  try { if (statSync(F.history).size > 2e6 || (mode === "30" && Math.random() < 0.05)) rewriteHistory(history(1000)); } catch {}
};
const saved = () => readJSON(F.saved, []);

// ───────────── HTTP API ─────────────
const fail = (msg, code = 400, extra = {}) => Object.assign(new Error(msg), { status: code, extra });
const conn = (id) => { const c = allConns().find((x) => x.id === id); if (!c) throw fail("Unknown connection"); return c; };
const authError = (e) => {
  if (e instanceof NeedPassword) return fail(e.message, 401, { code: "password" });
  if (e instanceof NeedSshPassword) return fail(e.message, 401, { code: "sshpassword" });
  return null;
};
/** Build a connection from the settings form (validated); secrets are handled by the caller. */
const fromForm = (f, id) => {
  if (f.engine === "sqlite") {
    const path = expand(String(f.file || "").trim());
    if (!path || !existsSync(path)) throw fail("That file doesn't exist");
    return { id, name: String(f.name || basename(path)).slice(0, 80), engine: "sqlite", file: path };
  }
  const host = String(f.host || "").trim(), user = String(f.user || "").trim();
  if (!host || !user) throw fail("Host (or socket path) and user are required");
  if (!/^[\w.:/~-]+$/.test(host)) throw fail("That host doesn't look right");
  const socket = host.startsWith("/") || host.startsWith("~") ? expand(host) : "";
  const [sh, sp] = String(f.sshHost || "").trim().split(":");
  if (sh && socket) throw fail("A socket connection can't go through SSH");
  if (sh && !/^[\w.-]+$/.test(sh)) throw fail("That SSH host doesn't look right");
  const mode = ["off", "prefer", "require", "verify"].includes(f.tlsMode) ? f.tlsMode : "prefer";
  return {
    id, name: String(f.name || host).slice(0, 80), engine: "mysql", host: socket ? "localhost" : host, port: Number(f.port || 3306), socket, user, database: String(f.database || "").trim(),
    ssh: sh ? { host: sh, port: Number(sp || 22), user: String(f.sshUser || "").trim(), keyFile: expand(String(f.sshKey || "").trim()) } : null,
    tls: { mode, ca: expand(String(f.ca || "").trim()) },
  };
};
const api = {
  async state() {
    const s = settings();
    return { version: VERSION, conns: allConns().map(publicConn), last: s.last, draft: s.draft || "", limit: s.limit, timeout: s.timeout, historyMode: s.history, history: history(), saved: saved(), workbench: existsSync(WB_FILE) };
  },
  async schema({ conn: id }) {
    const c = conn(id);
    try { const { schema, transport } = await schemaFor(c); return { schema, tables: Object.keys(schema).length, transport }; }
    catch (e) { throw authError(e) || e; }
  },
  /** Schema tree: without db the server's databases, with db its tables, views and columns. */
  async tree({ conn: id, db }) {
    const c = conn(id); let ses;
    try { ses = await open(c); } catch (e) { throw authError(e) || e; }
    if (ses.kind === "sqlite") {
      if (!db) return { databases: [{ name: "main", current: true }] };
      const tables = ses.db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
      return { db, tables: tables.map((t) => ({ name: t.name, view: t.type === "view", columns: ses.db.prepare(`PRAGMA table_info(${JSON.stringify(t.name)})`).all().map((r) => ({ name: r.name, type: (r.type || "").toLowerCase(), key: r.pk ? "PRI" : "", nullable: !r.notnull })) })) };
    }
    if (!db) {
      const [[cur]] = await ses.db.query("SELECT DATABASE() AS d");
      const [rows] = await ses.db.query("SHOW DATABASES");
      const hidden = new Set(["information_schema", "performance_schema", "mysql", "sys"]);
      const names = rows.map((r) => Object.values(r)[0]).filter((n) => !hidden.has(n));
      return { databases: names.sort((a, b) => (b === cur.d) - (a === cur.d) || a.localeCompare(b)).map((name) => ({ name, current: name === cur.d })) };
    }
    const [tabs] = await ses.db.query("SELECT TABLE_NAME AS n, TABLE_TYPE AS t, TABLE_ROWS AS r FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME", [db]);
    const [cols] = await ses.db.query("SELECT TABLE_NAME AS t, COLUMN_NAME AS n, COLUMN_TYPE AS ty, COLUMN_KEY AS k, IS_NULLABLE AS nu FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION LIMIT 100000", [db]);
    const by = {}; for (const r of cols) (by[r.t] ||= []).push({ name: r.n, type: r.ty, key: r.k || "", nullable: r.nu === "YES" });
    return { db, tables: tabs.map((t) => ({ name: t.n, view: /VIEW/i.test(t.t), rows: t.r === null ? null : Number(t.r), columns: by[t.n] || [] })) };
  },
  async run({ conn: id, sql, params = {}, confirm }) {
    const c = conn(id);
    const s = settings(); s.last = id; saveSettings(s);
    const stmts = splitStatements(String(sql || ""));
    if (!stmts.length) throw fail("Nothing to run");
    if (stmts.length > 50) throw fail("More than 50 statements; run them in smaller parts");
    for (const st of stmts) bindParams(st, params); // every placeholder filled in before anything runs
    const problems = stmts.map(readOnlyProblem);
    const writes = stmts.filter((_, i) => problems[i]);
    if (writes.length && !c.allowWrite) {
      const p = problems.find(Boolean);
      throw fail(`Writing is off for ${c.name}: ${p}. You can allow writing for this connection in Settings.`, 403, { code: "readonly" });
    }
    if (writes.length && !confirm) return { needConfirm: true, statements: writes.map((w) => w.slice(0, 400)) };
    const t0 = Date.now(), results = [];
    let error = null;
    try {
      const sess = await open(c);
      for (const st of stmts) results.push(await runOne(sess, st, s.limit, params));
    } catch (e) {
      const ae = authError(e); if (ae) throw ae;
      if (e.status) throw e;
      error = e.sqlMessage || e.message;
      if (/closed|ECONNRESET|PROTOCOL_CONNECTION_LOST|timeout/i.test(e.code || e.message)) await closeSession(c.id);
    }
    const last = [...results].reverse().find((r) => r.columns) || results[results.length - 1];
    // History keeps the query text with its {placeholders}, never the values filled in or any results.
    addHistory({ ts: Date.now(), conn: c.id, connName: c.name, sql: String(sql).slice(0, 20000), rows: last?.rows?.length ?? last?.affected ?? null, ms: Date.now() - t0, error: error ? "error" : undefined });
    return { results, error, ms: Date.now() - t0 };
  },
  async password({ conn: id, password }) { const c = conn(id); keychainSet("AlfredSQL", c.id, String(password || "")); await closeSession(c.id); return { ok: true }; },
  async sshPassword({ conn: id, password }) { const c = conn(id); keychainSet("AlfredSQL", `${c.id}:ssh`, String(password || "")); await closeSession(c.id); return { ok: true }; },
  async setWrite({ conn: id, allowWrite }) { const c = conn(id); const s = settings(); s.conns[c.id] = { ...s.conns[c.id], allowWrite: !!allowWrite }; saveSettings(s); await closeSession(c.id); return api.state(); },
  async settings({ limit, timeout, history: hm }) {
    const s = settings();
    if (limit) s.limit = Math.max(1, Math.min(10000, Number(limit) || 500));
    if (timeout) s.timeout = Math.max(5, Math.min(600, Number(timeout) || 30));
    if (["all", "30", "off"].includes(hm) && hm !== s.history) {
      s.history = hm; saveSettings(s);
      if (hm === "off") writeFileSync(F.history, "", { mode: 0o600 }); else if (hm === "30") rewriteHistory(history(5000));
    }
    saveSettings(s); await closeAll("settings changed"); return api.state();
  },
  /** Try a connection from the form without saving it. */
  async testConn(f) {
    const existing = f.id ? settings().extra.find((x) => x.id === f.id) : null;
    const c = { ...fromForm(f, f.id || "test"), allowWrite: false };
    const pw = f.password || (existing ? keychainGet("AlfredSQL", existing.id) : null);
    const sshPw = f.sshPassword || (existing ? keychainGet("AlfredSQL", `${existing.id}:ssh`) : null);
    let ses;
    try { ses = await connect(c.engine === "mysql" ? { ...c, keychain: null } : c, { password: pw ?? (c.engine === "mysql" ? "" : undefined), sshPassword: sshPw }); }
    catch (e) { const ae = authError(e); if (ae) throw ae; throw fail(e.sqlMessage || e.message); }
    try {
      if (ses.kind === "sqlite") { const n = ses.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n; return { ok: true, version: `SQLite, ${n} tables`, transport: "file" }; }
      const [[v]] = await ses.db.query("SELECT VERSION() AS v");
      return { ok: true, version: v.v, transport: ses.transport };
    } finally { try { ses.kind === "mysql" ? await ses.db.end() : ses.db.close(); } catch {} try { ses.tunnel?.proc.kill(); } catch {} }
  },
  /** Add or update a connection from the settings form. Blank password fields keep the stored ones. */
  async saveConn(f) {
    const s = settings();
    const prev = f.id ? s.extra.find((x) => x.id === f.id) : null;
    if (f.id && !prev) throw fail("Unknown connection");
    const id = prev?.id || (f.engine === "sqlite" ? "sq:" : "my:") + randomBytes(5).toString("hex");
    const c = fromForm(f, id);
    s.extra = prev ? s.extra.map((x) => (x.id === id ? c : x)) : [...s.extra, c];
    saveSettings(s);
    if (f.password) keychainSet("AlfredSQL", id, String(f.password));
    if (f.sshPassword) keychainSet("AlfredSQL", `${id}:ssh`, String(f.sshPassword));
    await closeSession(id);
    return { ...(await api.state()), saved: id };
  },
  async removeConn({ conn: id }) { const s = settings(); s.extra = s.extra.filter((x) => x.id !== id); delete s.conns[id]; saveSettings(s); await closeSession(id); return api.state(); },
  async save({ name, conn: id, sql }) {
    name = String(name || "").trim().slice(0, 80); if (!name) throw fail("Give the query a name");
    const list = saved().filter((x) => x.name.toLowerCase() !== name.toLowerCase()); list.unshift({ name, conn: id, sql: String(sql || ""), ts: Date.now() }); writeJSON(F.saved, list); return { saved: list };
  },
  async unsave({ name }) { const list = saved().filter((x) => x.name !== name); writeJSON(F.saved, list); return { saved: list }; },
  async draft({ sql, conn: id }) { const s = settings(); if (sql !== undefined) s.draft = String(sql).slice(0, 200000); if (id) s.last = id; saveSettings(s); return { ok: true }; },
  async clearHistory() { writeFileSync(F.history, "", { mode: 0o600 }); return { history: [] }; },
  async bye() { await closeAll("window closed"); return { ok: true }; },
  async copy({ text }) { if (process.env.SQLA_NO_PB) { writeFileSync(join(DATA, "clipboard.test"), String(text)); return { ok: true }; } spawnSync("/usr/bin/pbcopy", { input: String(text) }); return { ok: true }; },
  async export({ columns, rows, name }) {
    const q = (v) => (v === null || v === undefined ? "" : /[",\n\r]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const csv = [columns, ...rows].map((r) => r.map(q).join(",")).join("\r\n") + "\r\n";
    const dir = process.env.SQLA_DOWNLOADS || join(HOME, "Downloads");
    const file = join(dir, `${String(name || "query").replace(/[^\w.-]+/g, "_").slice(0, 60)}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}.csv`);
    writeFileSync(file, "\ufeff" + csv, { mode: 0o600 });
    if (!process.env.SQLA_NO_PB) spawnSync("/usr/bin/open", ["-R", file]);
    return { file };
  },
};

const serve = () => {
  const token = randomBytes(24).toString("hex");
  let last = Date.now(), beat = Date.now();
  const STATIC = { "/": ["index.html", "text/html"], "/index.html": ["index.html", "text/html"], "/app.js": ["app.js", "text/javascript"], "/app.css": ["app.css", "text/css"] };
  const srv = createServer(async (req, res) => {
    last = Date.now();
    const u = new URL(req.url, "http://127.0.0.1");
    const send = (code, type, body) => res.writeHead(code, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'" }).end(body);
    if (req.headers.host && !/^127\.0\.0\.1(:\d+)?$/.test(req.headers.host)) return send(403, "text/plain", "forbidden"); // DNS-rebinding guard
    if (STATIC[u.pathname] && req.method === "GET") return send(200, STATIC[u.pathname][1], readFileSync(join(WEB, STATIC[u.pathname][0])));
    if (u.pathname === "/favicon.ico") return res.writeHead(204).end();
    if (u.pathname === "/__close") { closeAll("window closed"); return send(200, "text/html", "<!doctype html><title>Closing</title>"); }
    if (u.pathname === "/askpass" && req.method === "POST") {
      // ssh's askpass helper trades its one-time nonce for the SSH password, once.
      let body = ""; for await (const c of req) { body += c; if (body.length > 200) break; }
      const secret = askpassNonces.get(body.trim()); askpassNonces.delete(body.trim());
      return secret === undefined ? send(404, "text/plain", "") : send(200, "text/plain", secret);
    }
    if (req.headers["x-token"] !== token) return send(403, "application/json", JSON.stringify({ error: "wrong token" }));
    beat = Date.now();
    if (u.pathname === "/api/ping") return send(200, "application/json", "{}");
    const name = u.pathname.replace(/^\/api\//, "");
    if (req.method !== "POST" || !Object.hasOwn(api, name)) return send(404, "application/json", JSON.stringify({ error: "not found" }));
    let body = ""; for await (const c of req) { body += c; if (body.length > 20e6) return send(413, "application/json", "{}"); }
    try {
      const out = await api[name](body ? JSON.parse(body) : {});
      send(200, "application/json", JSON.stringify(out));
    } catch (e) {
      log(`api ${name}: ${e.status || 500} ${e.code || e.extra?.code || ""}`.trim()); // no messages: they can contain data
      send(e.status || 500, "application/json", JSON.stringify({ error: e.sqlMessage || e.message, ...(e.extra || {}) }));
    }
  });
  srv.listen(0, "127.0.0.1", () => {
    serverPort = srv.address().port;
    writeJSON(F.state, { port: serverPort, token, pid: process.pid, version: VERSION });
    log(`helper ${VERSION} on 127.0.0.1:${serverPort}`);
  });
  const stop = async () => { await closeAll("helper stopping"); process.exit(0); };
  setInterval(() => {
    if (sessions.size && Date.now() - beat > BEAT_MS) closeAll("window no longer open");
    if (Date.now() - last > IDLE_MS) { log("idle, stopping"); stop(); }
  }, Math.min(10e3, BEAT_MS / 3));
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
};

// ───────────── Alfred commands ─────────────
const readState = () => readJSON(F.state, null);
const alive = async (s) => {
  if (!s || s.version !== VERSION) return false;
  try { return (await fetch(`http://127.0.0.1:${s.port}/api/ping`, { headers: { "X-Token": s.token }, signal: AbortSignal.timeout(800) })).ok; } catch { return false; }
};
const out = (o) => process.stdout.write(JSON.stringify(o));
const cmds = {
  async start([query = ""]) {
    let s = readState();
    if (!(await alive(s))) {
      if (s?.pid) { try { process.kill(s.pid); } catch {} }
      spawn(process.execPath, [SELF, "serve"], { detached: true, stdio: "ignore", env: process.env }).unref();
      for (let i = 0; i < 50 && !(await alive((s = readState()))); i++) await sleep(100);
    }
    if (!(await alive(s))) return out({ update: { ids: { fallback: { hidden: false, text: "The SQL helper did not start. Is Node.js installed? (brew install node)" } } } });
    const q = query ? `&q=${encodeURIComponent(query)}` : "";
    out({ update: { ids: { webview: { src: `http://127.0.0.1:${s.port}/?t=${s.token}${q}` } } } });
  },
  /** webkitview "changed": the page asks to close the window by visiting /__close. */
  nav([src = ""]) { out(/\/__close(\?|$)/.test(src) ? { finish: {} } : {}); },
  /** SSH_ASKPASS: print the SSH password for a password or passphrase prompt; refuse anything else (like host-key questions). */
  async askpass([prompt = ""]) {
    if (!/password|passphrase/i.test(prompt)) process.exit(1);
    const [port, nonce] = String(process.env.SQLA_ASKPASS || "").split(":");
    if (!port || !nonce) process.exit(1);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/askpass`, { method: "POST", body: nonce, signal: AbortSignal.timeout(3000) });
      if (!r.ok) process.exit(1);
      process.stdout.write((await r.text()) + "\n");
    } catch { process.exit(1); }
  },
  serve() { serve(); },
  async stop() { const s = readState(); if (s?.pid) { try { process.kill(s.pid); } catch {} } out({}); },
};
const [cmd, ...args] = process.argv.slice(2);
if (cmds[cmd]) await cmds[cmd](args);
