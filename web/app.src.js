// Alfred SQL editor page. Talks to the local helper over /api/* with the token from its own address.
import { EditorView, basicSetup } from "codemirror";
import { keymap } from "@codemirror/view";
import { Compartment, Prec, EditorSelection } from "@codemirror/state";
import { sql, MySQL, MariaSQL, SQLite } from "@codemirror/lang-sql";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { format } from "sql-formatter";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const TOKEN = params.get("t") || "";
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let S = { conns: [], history: [], saved: [], last: "", limit: 500 };
let conn = null, tab = "schema", results = [], shown = 0, running = false, selCell = null;

const api = async (name, body = {}) => {
  const r = await fetch(`/api/${name}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Token": TOKEN }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: `Helper answered ${r.status}` }));
  if (!r.ok) throw Object.assign(new Error(j.error || r.status), j);
  return j;
};
const toast = (msg) => { const el = $("toast"); el.textContent = msg; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (el.hidden = true), 2200); };

// ───────── editor ─────────
const colours = HighlightStyle.define([
  { tag: t.keyword, color: "var(--kw)", fontWeight: "600" },
  { tag: [t.string, t.special(t.string)], color: "var(--str)" },
  { tag: [t.number, t.bool, t.null], color: "var(--num)" },
  { tag: [t.lineComment, t.blockComment], color: "var(--cmt)", fontStyle: "italic" },
  { tag: [t.function(t.variableName), t.standard(t.name)], color: "var(--fn)" },
  { tag: [t.typeName, t.special(t.name)], color: "var(--type)" },
  { tag: [t.operator, t.punctuation], color: "var(--op)" },
]);
const lang = new Compartment();
const langFor = (c, schema = {}) => sql({ dialect: c?.engine === "sqlite" ? SQLite : MySQL, upperCaseKeywords: true, schema });
const view = new EditorView({
  parent: $("editor"),
  extensions: [
    basicSetup, EditorView.lineWrapping, lang.of(langFor(null)), syntaxHighlighting(colours),
    Prec.highest(keymap.of([
      { key: "Mod-Enter", run: () => (run(), true) },
      { key: "Shift-Mod-f", run: () => (fmt(), true) },
      { key: "Mod-s", run: () => (saveDialog(), true) },
    ])),
    EditorView.updateListener.of((u) => { if (u.docChanged) { scheduleDraft(); renderParams(); } }),
    EditorView.theme({ "&": { height: "100%" } }),
  ],
});
const doc = () => view.state.doc.toString();
const setDoc = (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: EditorSelection.cursor(text.length) });
let draftT; const scheduleDraft = () => { clearTimeout(draftT); draftT = setTimeout(() => api("draft", { sql: doc() }).catch(() => {}), 800); };

const fmt = () => {
  const sel = view.state.selection.main, text = sel.empty ? doc() : view.state.sliceDoc(sel.from, sel.to);
  try {
    // Keep {placeholders} intact: sql-formatter would split the braces.
    const keep = []; const masked = text.replace(/\{([A-Za-z_]\w*)\}/g, (m) => (keep.push(m), `__ph${keep.length - 1}__`));
    let out = format(masked, { language: conn?.engine === "sqlite" ? "sqlite" : "mysql", keywordCase: "upper", tabWidth: 2, linesBetweenQueries: 1 });
    out = out.replace(/__ph(\d+)__/g, (_, i) => keep[i]);
    view.dispatch(sel.empty ? { changes: { from: 0, to: view.state.doc.length, insert: out } } : { changes: { from: sel.from, to: sel.to, insert: out } });
  } catch (e) { toast(`Couldn't format: ${e.message.split("\n")[0]}`); }
  view.focus();
};

// ───────── placeholders {name} ─────────
const phNames = () => [...new Set([...doc().matchAll(/\{([A-Za-z_]\w*)\}/g)].map((m) => m[1]))];
const phValues = {};
function renderParams() {
  const names = phNames(), box = $("params");
  if (!names.length) { box.hidden = true; box.innerHTML = ""; return; }
  const have = [...box.querySelectorAll("input")].map((i) => i.name).join(",");
  if (have === names.join(",")) return;
  box.hidden = false;
  box.innerHTML = names.map((n) => `<label>${esc(n)}<input name="${esc(n)}" value="${esc(phValues[n] || "")}" spellcheck="false" autocomplete="off"></label>`).join("") + `<span class="muted small">Fill in, then ⌘↩</span>`;
  box.querySelectorAll("input").forEach((i) => { i.oninput = () => (phValues[i.name] = i.value); i.onkeydown = (e) => { if (e.key === "Enter" && (e.metaKey || !e.shiftKey)) { e.preventDefault(); run(); } }; });
}
// Values go to the helper separately and are bound by the database driver, never pasted into the SQL.
const paramsFor = (text) => {
  const names = [...new Set([...text.matchAll(/\{([A-Za-z_]\w*)\}/g)].map((m) => m[1]))];
  const params = {}, missing = [];
  for (const n of names) { const v = phValues[n]; if (v === undefined || v === "") missing.push(n); else params[n] = v; }
  return { params, missing };
};

// ───────── connections ─────────
function renderConns() {
  const sel = $("connSel");
  sel.innerHTML = S.conns.map((c, i) => `<option value="${esc(c.id)}">${i < 9 ? `⌘${i + 1}  ` : ""}${esc(c.name)} · ${esc(c.detail)}</option>`).join("") || `<option value="">No connections. Open Settings to add one</option>`;
  if (conn && S.conns.some((c) => c.id === conn.id)) sel.value = conn.id;
}
async function pickConn(id) {
  conn = S.conns.find((c) => c.id === id) || S.conns[0] || null;
  if (conn) $("connSel").value = conn.id;
  renderMode();
  $("connDot").className = "dot"; $("schemaInfo").textContent = ""; TRANSPORT = "";
  view.dispatch({ effects: lang.reconfigure(langFor(conn)) });
  TR.dbs = null; TR.err = ""; if (tab === "schema") renderList();
  if (!conn) return;
  api("draft", { conn: conn.id }).catch(() => {});
  loadSchema();
}
async function loadSchema() {
  const c = conn; $("connDot").className = "dot busy"; $("schemaInfo").textContent = c.ssh ? "Opening SSH tunnel…" : "Connecting…";
  try {
    const { schema, tables, transport } = await api("schema", { conn: c.id });
    if (c !== conn) return;
    TRANSPORT = transport;
    view.dispatch({ effects: lang.reconfigure(langFor(c, schema)) });
    $("connDot").className = "dot ok"; $("schemaInfo").textContent = `Autocomplete from ${tables} table${tables === 1 ? "" : "s"}`;
    status(); loadTree();
  } catch (e) {
    if (c !== conn) return;
    $("connDot").className = "dot bad"; $("schemaInfo").textContent = "Not connected";
    if (e.code === "password") passwordDialog(c); else if (e.code === "sshpassword") sshPasswordDialog(c, e.message); else showError(e.message);
  }
}
function renderMode() {
  const b = $("modeBadge");
  b.className = `badge ${conn?.allowWrite ? "rw" : "ro"}`; b.textContent = conn?.allowWrite ? "Writing allowed" : "Read-only";
  status();
}
let TRANSPORT = "";
const TRANSPORT_TEXT = { ssh: "Encrypted: SSH tunnel", "tls-verified": "Encrypted: TLS, certificate verified", tls: "Encrypted: TLS, certificate not verified", local: "On this Mac", file: "Local file", plain: "Not encrypted" };
const status = () => {
  const t = conn && TRANSPORT ? TRANSPORT_TEXT[TRANSPORT] || "" : "";
  $("statusLeft").innerHTML = conn ? `${esc(conn.engine === "sqlite" ? "SQLite" : "MySQL / MariaDB")} · ${esc(conn.source)}${conn.database ? ` · ${esc(conn.database)}` : ""}${t ? ` · <span class="${TRANSPORT === "plain" ? "warn" : ""}" title="${TRANSPORT === "plain" ? "Queries and results travel over the network unencrypted. Use TLS or an SSH tunnel for anything outside your own network." : ""}">${esc(t)}</span>` : ""}` : "";
  $("statusRight").textContent = conn ? (conn.allowWrite ? "Writing is on for this connection · each write asks first" : "Writing is off for this connection · unlock in Settings (⌘,)") : "";
};

// ───────── run ─────────
async function run(confirm = false) {
  if (running || !conn) { if (!conn) settingsDialog(); return; }
  const sel = view.state.selection.main;
  const text = sel.empty ? doc() : view.state.sliceDoc(sel.from, sel.to);
  const { params, missing } = paramsFor(text);
  if (missing.length) { $("params").querySelector(`input[name="${missing[0]}"]`)?.focus(); toast(`Fill in {${missing[0]}} first`); return; }
  running = true; $("runBtn").disabled = true; $("resInfo").textContent = "Running…";
  try {
    const r = await api("run", { conn: conn.id, sql: text, params, confirm });
    if (r.needConfirm) return confirmDialog(r.statements);
    results = r.results; shown = Math.max(0, results.findLastIndex((x) => x.columns));
    renderResults(r.error, r.ms);
    refreshLists();
    if (r.results.some((x) => !x.columns)) loadTree();
  } catch (e) {
    if (e.code === "password") passwordDialog(conn); else if (e.code === "sshpassword") sshPasswordDialog(conn, e.message);
    else if (e.code === "param") { $("params").querySelector(`input[name="${e.param}"]`)?.focus(); toast(e.message); }
    else showError(e.message);
  } finally { running = false; $("runBtn").disabled = false; }
}
function showError(msg) { results = []; $("resTabs").innerHTML = ""; $("resInfo").textContent = ""; $("results").innerHTML = `<div class="msg err">${esc(msg)}</div>`; }
function renderResults(error, ms) {
  $("resTabs").innerHTML = results.length > 1 ? results.map((r, i) => `<button data-i="${i}" class="${i === shown ? "on" : ""}">${i + 1}${r.columns ? "" : " ✓"}</button>`).join("") : "";
  $("resTabs").querySelectorAll("button").forEach((b) => (b.onclick = () => { shown = +b.dataset.i; renderResults(error, ms); }));
  const r = results[shown];
  let html = "";
  if (r?.columns) {
    $("resInfo").textContent = `${r.rows.length}${r.truncated ? "+" : ""} row${r.rows.length === 1 ? "" : "s"} · ${r.ms} ms${r.truncated ? ` · showing the first ${r.limit}` : ""}`;
    html = `<table><thead><tr><th class="rn">#</th>${r.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${r.rows.map((row, i) => `<tr><td class="rn">${i + 1}</td>${row.map((v, j) => v === null ? `<td class="null" data-r="${i}" data-c="${j}">NULL</td>` : `<td class="${typeof v === "number" || /^-?\d+(\.\d+)?$/.test(v) ? "n" : ""}" data-r="${i}" data-c="${j}" title="${esc(String(v).slice(0, 500))}">${esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    if (!r.rows.length) html += `<p class="empty">No rows.</p>`;
  } else if (r) {
    $("resInfo").textContent = `${r.ms} ms`;
    html = `<div class="msg ok">${r.affected} row${r.affected === 1 ? "" : "s"} affected</div>`;
  } else $("resInfo").textContent = `${ms} ms`;
  if (error) html += `<div class="msg err">${esc(error)}</div>`;
  $("results").innerHTML = html || `<p class="empty">Done.</p>`;
}
$("results").addEventListener("click", (e) => {
  const td = e.target.closest("td[data-r]"); if (!td) return;
  $("results").querySelector("td.sel")?.classList.remove("sel"); td.classList.add("sel"); selCell = td;
});
const tsv = (r) => [r.columns, ...r.rows].map((row) => row.map((v) => (v === null ? "NULL" : String(v).replace(/[\t\n\r]+/g, " "))).join("\t")).join("\n");
async function copyTable() { const r = results[shown]; if (!r?.columns) return toast("Nothing to copy"); await api("copy", { text: tsv(r) }); toast(`Copied ${r.rows.length} rows as a table`); }
async function exportCsv() { const r = results[shown]; if (!r?.columns) return toast("Nothing to export"); const { file } = await api("export", { columns: r.columns, rows: r.rows, name: conn?.name }); toast(`Saved ${file.split("/").pop()} to Downloads`); }

// ───────── history and saved ─────────
const ago = (ts) => { const s = (Date.now() - ts) / 1000; if (s < 60) return "just now"; if (s < 3600) return `${Math.floor(s / 60)} min ago`; const d = new Date(ts); return s < 86400 ? d.toTimeString().slice(0, 5) : s < 172800 ? "yesterday" : d.toLocaleDateString(); };
const connName = (id, fb) => (id ? S.conns.find((c) => c.id === id)?.name || fb || "removed connection" : "any connection");
// ───────── schema tree ─────────
const TR = { conn: null, dbs: null, err: "", open: new Set(), data: {}, tables: new Set(), loading: new Set() };
const ICON = {
  db: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>',
  tb: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10"/></svg>',
  vw: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--fn)" stroke-width="2"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  pk: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--amber)" stroke-width="2.2"><circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3 21 2M16 7l3 3M18 5l2 2"/></svg>',
  col: '<svg width="8" height="8" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3" fill="var(--muted)"/></svg>',
};
const ident = (n) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(n) ? n : conn?.engine === "sqlite" ? `"${n.replace(/"/g, '""')}"` : `\`${n.replace(/`/g, "``")}\``);
const curDb = () => TR.dbs?.find((d) => d.current)?.name;
const qualified = (db, t) => (db && db !== curDb() && db !== "main" ? `${ident(db)}.${ident(t)}` : ident(t));
async function loadTree() {
  const c = conn; TR.conn = c?.id; TR.dbs = null; TR.err = ""; TR.open = new Set(); TR.data = {}; TR.tables = new Set();
  if (tab === "schema") renderList();
  if (!c) return;
  try {
    const { databases } = await api("tree", { conn: c.id });
    if (c !== conn) return;
    TR.dbs = databases;
    const cur = databases.find((d) => d.current) || (databases.length === 1 ? databases[0] : null);
    if (cur) await openDb(cur.name); else if (tab === "schema") renderList();
  } catch (e) { if (c === conn) { TR.err = e.message; if (tab === "schema") renderList(); } }
}
async function openDb(name) {
  TR.open.add(name);
  if (!TR.data[name]) {
    TR.loading.add(name); if (tab === "schema") renderList();
    try { const r = await api("tree", { conn: conn.id, db: name }); TR.data[name] = r.tables; }
    catch (e) { TR.data[name] = []; toast(e.message); }
    TR.loading.delete(name);
  }
  if (tab === "schema") renderList();
}
const fmtRows = (n) => (n === null || n === undefined ? "" : n === 0 ? "0" : n >= 1e6 ? `~${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `~${(n / 1e3).toFixed(1)}k` : `~${n}`);
function renderTree(ul, q) {
  if (!conn) { ul.innerHTML = `<li class="tr note">No connection</li>`; return; }
  if (TR.err) { ul.innerHTML = `<li class="tr note">${esc(TR.err)}</li>`; return; }
  if (!TR.dbs) { ul.innerHTML = `<li class="tr note">Loading schema…</li>`; return; }
  const out = [];
  for (const d of TR.dbs) {
    const tables = TR.data[d.name];
    let shown = tables || [];
    if (q) shown = shown.map((t) => { const tm = t.name.toLowerCase().includes(q); const cols = t.columns.filter((c) => c.name.toLowerCase().includes(q)); return tm || cols.length ? { ...t, hit: cols, tm } : null; }).filter(Boolean);
    if (q && tables && !shown.length) continue;
    const isOpen = TR.open.has(d.name) || (q && shown.length);
    out.push(`<li class="tr db ${d.current ? "cur" : ""}" data-db="${esc(d.name)}"><span class="chev">${isOpen ? "▼" : "▶"}</span><span class="ico">${ICON.db}</span><span class="lbl">${esc(d.name)}</span>${TR.loading.has(d.name) ? '<span class="ty">loading…</span>' : tables ? `<span class="ty">${tables.length}</span>` : ""}</li>`);
    if (!isOpen || !tables) continue;
    for (const t of shown) {
      const key = `${d.name}.${t.name}`;
      const tOpen = TR.tables.has(key) || (q && t.hit?.length && !t.tm);
      out.push(`<li class="tr tb" data-db="${esc(d.name)}" data-t="${esc(t.name)}" style="padding-left:20px" title="Double-click to insert the name · ▶ shows rows"><span class="chev">${tOpen ? "▼" : "▶"}</span><span class="ico">${t.view ? ICON.vw : ICON.tb}</span><span class="lbl">${esc(t.name)}</span><span class="ty">${fmtRows(t.rows)}</span><button class="act" data-act="rows" aria-label="Show rows of ${esc(t.name)}">▶ rows</button></li>`);
      if (!tOpen) continue;
      const cols = q && !t.tm ? t.hit : t.columns;
      for (const c of cols) out.push(`<li class="tr col ${c.key === "PRI" ? "pk" : ""}" data-db="${esc(d.name)}" data-t="${esc(t.name)}" data-c="${esc(c.name)}" style="padding-left:42px" title="${esc(c.type)}${c.nullable ? ", nullable" : ""}${c.key ? `, key ${esc(c.key)}` : ""} · double-click to insert"><span class="ico">${c.key === "PRI" ? ICON.pk : ICON.col}</span><span class="lbl">${esc(c.name)}</span><span class="ty">${esc(c.type)}</span></li>`);
    }
  }
  ul.innerHTML = out.join("") || `<li class="tr note">${q ? "No tables or columns match" : "No databases"}</li>`;
}
const insertText = (text) => { const r = view.state.selection.main; view.dispatch({ changes: { from: r.from, to: r.to, insert: text }, selection: EditorSelection.cursor(r.from + text.length) }); view.focus(); };
$("list").addEventListener("click", (e) => {
  const li = e.target.closest("li.tr"); if (!li || tab !== "schema") return;
  const { db, t, c } = li.dataset;
  if (e.target.closest('[data-act="rows"]')) {
    setDoc(`SELECT * FROM ${qualified(db, t)} LIMIT 100;`); run(); toast("⌘Z brings back your previous query"); return;
  }
  // The list re-renders on every click, so a double-click is read from the click count.
  if (c) { if (e.detail === 2) insertText(ident(c)); return; }
  if (t) {
    const k = `${db}.${t}`;
    if (e.detail === 2) { TR.tables.has(k) ? TR.tables.delete(k) : TR.tables.add(k); renderList(); insertText(qualified(db, t)); return; }
    TR.tables.has(k) ? TR.tables.delete(k) : TR.tables.add(k); renderList(); return;
  }
  if (db && e.detail === 1) { if (TR.open.has(db)) { TR.open.delete(db); renderList(); } else openDb(db); }
});

function renderList() {
  const q = $("search").value.trim().toLowerCase();
  const ul = $("list");
  if (tab === "schema") return renderTree(ul, q);
  if (tab === "history") {
    const items = S.history.filter((h) => !q || h.sql.toLowerCase().includes(q) || (h.connName || "").toLowerCase().includes(q)).slice(0, 200);
    ul.innerHTML = items.map((h, i) => `<li data-i="${S.history.indexOf(h)}"><div class="q">${esc(h.sql.replace(/\s+/g, " ").slice(0, 120))}</div><div class="m ${h.error ? "err" : ""}">${esc(connName(h.conn, h.connName))} · ${h.error ? "error" : `${h.rows ?? 0} row${h.rows === 1 ? "" : "s"}`} · ${h.ms} ms · ${ago(h.ts)}</div></li>`).join("") || `<li class="muted small" style="cursor:default">${q ? "No matches" : "Queries you run show up here"}</li>`;
    ul.querySelectorAll("li[data-i]").forEach((li) => (li.onclick = () => { const h = S.history[+li.dataset.i]; setDoc(h.sql); if (h.conn !== conn?.id && S.conns.some((c) => c.id === h.conn)) pickConn(h.conn); view.focus(); }));
  } else {
    const items = S.saved.filter((x) => !q || x.name.toLowerCase().includes(q) || x.sql.toLowerCase().includes(q));
    ul.innerHTML = items.map((x) => { const ph = [...new Set([...x.sql.matchAll(/\{([A-Za-z_]\w*)\}/g)].map((m) => m[1]))]; return `<li data-n="${esc(x.name)}"><div class="nm">${esc(x.name)}</div><div class="m">${esc(connName(x.conn))}${ph.length ? ` · {${ph.map(esc).join("}, {")}}` : ""}</div><button class="x" title="Delete" aria-label="Delete ${esc(x.name)}">✕</button></li>`; }).join("") || `<li class="muted small" style="cursor:default">${q ? "No matches" : "Save a query with ⌘S"}</li>`;
    ul.querySelectorAll("li[data-n]").forEach((li) => {
      li.onclick = (e) => {
        const x = S.saved.find((s) => s.name === li.dataset.n);
        if (e.target.closest(".x")) return api("unsave", { name: x.name }).then((r) => { S.saved = r.saved; renderList(); });
        loadSaved(x);
      };
    });
  }
}
function loadSaved(x, args = "") {
  setDoc(x.sql);
  if (x.conn !== conn?.id && S.conns.some((c) => c.id === x.conn)) pickConn(x.conn);
  const names = phNames();
  if (args && names.length) phValues[names[0]] = args;
  $("params").innerHTML = ""; renderParams();
  const empty = names.find((n) => !phValues[n]);
  if (empty) $("params").querySelector(`input[name="${empty}"]`)?.focus(); else view.focus();
  return !empty;
}
async function refreshLists() { try { const st = await api("state"); S.history = st.history; S.saved = st.saved; renderList(); } catch {} }
const setTab = (tb) => {
  tab = tb;
  $("tabSchema").classList.toggle("on", tb === "schema"); $("tabHist").classList.toggle("on", tb === "history"); $("tabSaved").classList.toggle("on", tb === "saved");
  $("search").placeholder = { schema: "Filter tables and columns  ⌘K", history: "Search history  ⌘K", saved: "Search saved queries  ⌘K" }[tb];
  renderList();
};

// ───────── dialogs ─────────
const modal = (html, onOpen) => { $("modalBody").innerHTML = html; $("modal").hidden = false; onOpen?.($("modalBody")); };
const closeModal = () => { $("modal").hidden = true; $("modalBody").innerHTML = ""; view.focus(); };
$("modal").addEventListener("mousedown", (e) => { if (e.target === $("modal")) closeModal(); });
function confirmDialog(stmts) {
  modal(`<h2>Run ${stmts.length === 1 ? "this change" : `these ${stmts.length} changes`} on ${esc(conn.name)}?</h2><p>This writes to the database and can't be undone from here.</p><pre>${esc(stmts.join(";\n\n"))}</pre><div class="row"><button class="btn" data-a="no">Cancel</button><button class="btn danger" data-a="yes">Run on ${esc(conn.name)}</button></div>`, (b) => {
    b.querySelector('[data-a="no"]').onclick = closeModal; b.querySelector('[data-a="no"]').focus();
    b.querySelector('[data-a="yes"]').onclick = () => { closeModal(); run(true); };
  });
}
function passwordDialog(c) {
  modal(`<h2>Password for ${esc(c.name)}</h2><p>${c.source === "Workbench" ? "MySQL Workbench has no saved password for this connection, or macOS didn't allow reading it. " : ""}It's stored in your macOS Keychain.</p><label class="f">Password for ${esc(c.detail)}</label><input id="pw" type="password" autocomplete="off"><div class="row"><button class="btn" data-a="no">Cancel</button><button class="btn primary" data-a="yes">Connect</button></div>`, (b) => {
    const pw = b.querySelector("#pw"); pw.focus();
    const go = async () => { await api("password", { conn: c.id, password: pw.value }); closeModal(); loadSchema(); };
    pw.onkeydown = (e) => { if (e.key === "Enter") go(); };
    b.querySelector('[data-a="no"]').onclick = closeModal; b.querySelector('[data-a="yes"]').onclick = go;
  });
}
function sshPasswordDialog(c, why) {
  modal(`<h2>SSH password for ${esc(c.name)}</h2><p>${esc(why || "The SSH server asked for a password.")} An SSH key is safer; if you use a password, it's stored in your macOS Keychain and only handed to ssh when the tunnel opens.</p><label class="f">SSH password (or key passphrase)</label><input id="pw" type="password" autocomplete="off"><div class="row"><button class="btn" data-a="no">Cancel</button><button class="btn primary" data-a="yes">Connect</button></div>`, (b) => {
    const pw = b.querySelector("#pw"); pw.focus();
    const go = async () => { await api("sshPassword", { conn: c.id, password: pw.value }); closeModal(); loadSchema(); };
    pw.onkeydown = (e) => { if (e.key === "Enter") go(); };
    b.querySelector('[data-a="no"]').onclick = closeModal; b.querySelector('[data-a="yes"]').onclick = go;
  });
}
function saveDialog() {
  const text = doc().trim(); if (!text) return toast("Nothing to save");
  const first = text.match(/^--\s*(.+)/)?.[1] || "";
  modal(`<h2>Save query</h2><p>Use {name} in the query for values you fill in when you run it, like <code>WHERE email = {email}</code>. From Alfred, type <code>sql</code> and the start of the name, then the value.</p><label class="f">Name</label><input id="nm" type="text" value="${esc(first.slice(0, 60))}"><div class="row"><button class="btn" data-a="no">Cancel</button><button class="btn primary" data-a="yes">Save</button></div>`, (b) => {
    const nm = b.querySelector("#nm"); nm.focus(); nm.select();
    const go = async () => { const r = await api("save", { name: nm.value, conn: conn?.id, sql: doc() }); S.saved = r.saved; closeModal(); setTab("saved"); toast("Saved"); };
    nm.onkeydown = (e) => { if (e.key === "Enter") go(); };
    b.querySelector('[data-a="no"]').onclick = closeModal; b.querySelector('[data-a="yes"]').onclick = go;
  });
}
const TLS_OPTS = [["prefer", "If the server offers it"], ["require", "Required"], ["verify", "Required + verify certificate"], ["off", "Off"]];
/** mysql://user:pass@host:3306/db?ssl-mode=REQUIRED → form fields. Also mariadb:// and sqlite:///path. */
function parseUrl(text) {
  const t = text.trim();
  if (/^(sqlite|file):/i.test(t)) return { engine: "sqlite", file: decodeURIComponent(t.replace(/^(sqlite|file):(\/\/)?/i, "")) };
  let u; try { u = new URL(t.replace(/^(mysql2?|mariadb|mysqlx)(\+\w+)?:/i, "http:")); } catch { return null; }
  if (!/^(mysql2?|mariadb|mysqlx)(\+\w+)?:/i.test(t)) return null;
  const q = Object.fromEntries([...u.searchParams].map(([k, v]) => [k.toLowerCase().replace(/_/g, "-"), v]));
  const mode = (q["ssl-mode"] || q.sslmode || "").toLowerCase();
  let tlsMode = /disable/.test(mode) ? "off" : /verify/.test(mode) ? "verify" : /require/.test(mode) ? "require" : /prefer/.test(mode) ? "prefer" : "";
  if (!tlsMode && q.ssl) tlsMode = /rejectunauthorized"?\s*:\s*true/i.test(q.ssl) ? "verify" : /^(true|1|required?)$/i.test(q.ssl) ? "require" : /^(false|0)$/i.test(q.ssl) ? "off" : "";
  if (!tlsMode && /^(true|1)$/i.test(q.tls || "")) tlsMode = "require";
  return {
    engine: "mysql", host: decodeURIComponent(u.hostname), port: u.port || "3306", user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, "")), tlsMode: tlsMode || "prefer", ca: q["ssl-ca"] || q.sslrootcert || q.ca || "", name: decodeURIComponent(u.hostname),
  };
}
function connDialog(form = { engine: "mysql", tlsMode: "prefer", port: "3306" }) {
  const f = { ...form };
  const v = (k) => esc(f[k] ?? "");
  const mysqlFields = `
<label class="f">Paste a connection URL to fill in the form (optional)</label><input id="cf-url" type="text" placeholder="mysql://user:password@host:3306/database?ssl-mode=REQUIRED" autocomplete="off" spellcheck="false">
<div class="grid2"><div><label class="f">Name</label><input id="cf-name" type="text" value="${v("name")}"></div><div><label class="f">Database (optional)</label><input id="cf-database" type="text" value="${v("database")}"></div>
<div><label class="f">Host, IP or socket path</label><input id="cf-host" type="text" value="${v("host")}" placeholder="db.example.com or /tmp/mysql.sock" spellcheck="false"></div><div><label class="f">Port</label><input id="cf-port" type="number" value="${v("port")}"></div>
<div><label class="f">User</label><input id="cf-user" type="text" value="${v("user")}" spellcheck="false"></div><div><label class="f">Password${f.hasPassword ? " (leave empty to keep)" : ""}</label><input id="cf-password" type="password" autocomplete="off" value="${v("password")}"></div>
<div><label class="f">TLS</label><select id="cf-tlsMode">${TLS_OPTS.map(([k, l]) => `<option value="${k}" ${f.tlsMode === k ? "selected" : ""}>${l}</option>`).join("")}</select></div><div><label class="f">CA certificate file (optional)</label><input id="cf-ca" type="text" value="${v("ca")}" placeholder="~/certs/ca.pem" spellcheck="false"></div></div>
<details ${f.sshHost ? "open" : ""}><summary>Through an SSH tunnel</summary><div class="grid2"><div><label class="f">SSH host (host or host:port)</label><input id="cf-sshHost" type="text" value="${v("sshHost")}" spellcheck="false"></div><div><label class="f">SSH user</label><input id="cf-sshUser" type="text" value="${v("sshUser")}" spellcheck="false"></div>
<div><label class="f">SSH key file (optional; else ssh-agent)</label><input id="cf-sshKey" type="text" value="${v("sshKey")}" placeholder="~/.ssh/id_ed25519" spellcheck="false"></div><div><label class="f">SSH password${f.hasSshPassword ? " (leave empty to keep)" : " (only without a key)"}</label><input id="cf-sshPassword" type="password" autocomplete="off"></div></div></details>`;
  const sqliteFields = `<div class="grid2"><div><label class="f">Name</label><input id="cf-name" type="text" value="${v("name")}"></div><div></div></div><label class="f">SQLite file (drag it from Finder into this field)</label><input id="cf-file" type="text" value="${v("file")}" placeholder="~/Documents/app.db" spellcheck="false">`;
  modal(`<h2>${f.id ? "Edit connection" : "Add a connection"}</h2>
${f.id ? "" : `<div class="seg" style="margin:8px 0 4px"><button data-eng="mysql" class="${f.engine === "mysql" ? "on" : ""}">MySQL / MariaDB</button><button data-eng="sqlite" class="${f.engine === "sqlite" ? "on" : ""}">SQLite file</button></div>`}
${f.engine === "sqlite" ? sqliteFields : mysqlFields}
<p id="cf-msg" class="small" style="min-height:18px;margin:10px 0 0"></p>
<div class="row"><button class="btn" data-a="back">Back</button><span class="grow"></span><button class="btn" data-a="test">Test connection</button><button class="btn primary" data-a="save">${f.id ? "Save" : "Add"}</button></div>`, (b) => {
    const read = () => { const o = { ...f }; b.querySelectorAll("[id^=cf-]").forEach((el) => { if (el.id !== "cf-url") o[el.id.slice(3)] = el.value; }); return o; };
    const msg = (t, ok) => { const m = b.querySelector("#cf-msg"); m.textContent = t; m.style.color = ok ? "var(--green)" : "var(--red)"; };
    b.querySelectorAll("[data-eng]").forEach((x) => (x.onclick = () => connDialog({ ...read(), engine: x.dataset.eng })));
    const url = b.querySelector("#cf-url");
    if (url) url.oninput = () => { const p = parseUrl(url.value); if (!p) return; url.value = ""; connDialog({ ...read(), ...p, name: read().name || p.name }); toast(p.password ? "Filled in from the URL, including the password" : "Filled in from the URL"); };
    b.querySelector('[data-a="back"]').onclick = settingsDialog;
    b.querySelector('[data-a="test"]').onclick = async () => {
      msg("Connecting…", true);
      try { const r = await api("testConn", read()); msg(`Connected: ${r.version} · ${TRANSPORT_TEXT[r.transport] || r.transport}`, r.transport !== "plain"); }
      catch (e) { msg(e.code === "password" ? "Needs a password" : e.code === "sshpassword" ? `${e.message}: add an SSH key or SSH password` : e.message); }
    };
    b.querySelector('[data-a="save"]').onclick = async () => {
      try { const st = await api("saveConn", read()); Object.assign(S, st); renderConns(); await pickConn(st.saved); settingsDialog(); toast("Connection saved"); }
      catch (e) { msg(e.message); }
    };
    b.querySelector("#cf-name")?.focus();
  });
}
function settingsDialog() {
  const li = S.conns.map((c) => `<li><div class="grow"><div class="nm">${esc(c.name)}</div><div class="m">${esc(c.source)} · ${esc(c.detail)}</div></div><label class="switch"><input type="checkbox" data-w="${esc(c.id)}" ${c.allowWrite ? "checked" : ""}> Allow writing</label>${c.form ? `<button class="btn sm" data-ed="${esc(c.id)}">Edit</button><button class="btn sm" data-rm="${esc(c.id)}">Remove</button>` : ""}</li>`).join("");
  modal(`<h2>Settings</h2>
<p>Connections from MySQL Workbench appear automatically${S.workbench ? " (edit those in Workbench)" : " (no Workbench connections found on this Mac)"}. Every connection is read-only until you allow writing; even then each change asks first.</p>
<ul class="conns">${li || `<li class="muted">No connections yet</li>`}</ul>
<div class="row" style="justify-content:flex-start;margin-top:0"><button class="btn" id="addConn">Add a connection…</button></div>
<div class="grid2" style="margin-top:12px"><div><label class="f">Rows to show (LIMIT added to queries without one)</label><input id="lim" type="number" value="${S.limit}"></div><div><label class="f">Query timeout (seconds)</label><input id="tmo" type="number" value="${S.timeout}"></div>
<div><label class="f">Query history</label><select id="hist"><option value="all" ${S.historyMode === "all" ? "selected" : ""}>Keep</option><option value="30" ${S.historyMode === "30" ? "selected" : ""}>Keep 30 days</option><option value="off" ${S.historyMode === "off" ? "selected" : ""}>Off (and clear it)</option></select></div></div>
<div class="row"><button class="btn" id="clr">Clear history</button><span class="grow"></span><button class="btn primary" data-a="done">Done</button></div>`, (b) => {
    const apply = (st) => { Object.assign(S, st); renderConns(); pickConn(conn?.id && S.conns.some((c) => c.id === conn.id) ? conn.id : S.conns[0]?.id); settingsDialog(); };
    b.querySelectorAll("[data-w]").forEach((cb) => (cb.onchange = async () => apply(await api("setWrite", { conn: cb.dataset.w, allowWrite: cb.checked }))));
    b.querySelectorAll("[data-rm]").forEach((x) => (x.onclick = async () => apply(await api("removeConn", { conn: x.dataset.rm }))));
    b.querySelectorAll("[data-ed]").forEach((x) => (x.onclick = () => { const c = S.conns.find((k) => k.id === x.dataset.ed); connDialog({ ...c.form, id: c.id }); }));
    b.querySelector("#addConn").onclick = () => connDialog();
    b.querySelector("#clr").onclick = async () => { await api("clearHistory"); S.history = []; renderList(); toast("History cleared"); };
    b.querySelector('[data-a="done"]').onclick = async () => {
      const lim = b.querySelector("#lim").value, tmo = b.querySelector("#tmo").value, hm = b.querySelector("#hist").value;
      if (+lim !== S.limit || +tmo !== S.timeout || hm !== S.historyMode) { Object.assign(S, await api("settings", { limit: lim, timeout: tmo, history: hm })); renderList(); loadSchema(); }
      closeModal();
    };
  });
}

// ───────── wiring ─────────
$("runBtn").onclick = () => run(); $("fmtBtn").onclick = fmt; $("settingsBtn").onclick = settingsDialog; $("modeBadge").onclick = settingsDialog;
$("copyBtn").onclick = copyTable; $("csvBtn").onclick = exportCsv;
$("connSel").onchange = (e) => pickConn(e.target.value);
$("tabSchema").onclick = () => setTab("schema"); $("tabHist").onclick = () => setTab("history"); $("tabSaved").onclick = () => setTab("saved");
$("search").oninput = renderList;
$("search").onkeydown = (e) => { if (e.key === "Enter") { $("list").querySelector("li[data-i],li[data-n]")?.click(); } if (e.key === "Escape") { $("search").value = ""; renderList(); view.focus(); } };
document.addEventListener("keydown", (e) => {
  if (!$("modal").hidden) { if (e.key === "Escape") { e.preventDefault(); closeModal(); } return; }
  const k = e.key.toLowerCase();
  if (e.metaKey && !e.shiftKey && /^[1-9]$/.test(k)) { const c = S.conns[+k - 1]; if (c) { e.preventDefault(); pickConn(c.id); } }
  else if (e.metaKey && k === "k") { e.preventDefault(); $("search").focus(); $("search").select(); }
  else if (e.metaKey && e.shiftKey && k === "c" && !window.getSelection().toString()) { e.preventDefault(); copyTable(); }
  else if (e.metaKey && k === "e") { e.preventDefault(); exportCsv(); }
  else if (e.metaKey && k === ",") { e.preventDefault(); settingsDialog(); }
  else if (e.metaKey && k === "w") { e.preventDefault(); location.href = "/__close"; }
  else if (e.metaKey && k === "c" && selCell && !window.getSelection().toString() && document.activeElement === document.body) { e.preventDefault(); api("copy", { text: selCell.classList.contains("null") ? "" : selCell.textContent }).then(() => toast("Copied cell")); }
  else if (e.metaKey && k === "enter" && document.activeElement?.closest?.("#params")) { e.preventDefault(); run(); }
});

// Heartbeat: the helper closes tunnels and connections soon after the window stops sending these.
setInterval(() => fetch("/api/ping", { headers: { "X-Token": TOKEN } }).catch(() => {}), 15000);
addEventListener("pagehide", () => { fetch("/api/bye", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json", "X-Token": TOKEN }, body: "{}" }).catch(() => {}); });

(async () => {
  try {
    S = await api("state");
    renderConns(); setTab("schema");
    if (S.draft) setDoc(S.draft); else setDoc("-- ⌘↩ runs the query (or the selected part) · ⇧⌘F formats · ⌘S saves\nSELECT 1;");
    await pickConn(S.conns.some((c) => c.id === S.last) ? S.last : S.conns[0]?.id);
    const q = (params.get("q") || "").trim();
    if (q) {
      // From Alfred: "sql <saved name> <value>": the longest saved-name prefix wins, the rest fills the first placeholder.
      const lower = q.toLowerCase();
      const words = lower.split(/\s+/);
      let best = null, used = 0;
      for (let n = words.length; n >= 1 && !best; n--) { const pre = words.slice(0, n).join(" "); best = S.saved.find((x) => x.name.toLowerCase().startsWith(pre)); if (best) used = n; }
      if (best) { setTab("saved"); const rest = q.split(/\s+/).slice(used).join(" "); if (loadSaved(best, rest) && rest) run(); }
      else { $("search").value = q; renderList(); }
    }
    if (!S.conns.length) settingsDialog();
    view.focus();
  } catch (e) { showError(`Couldn't reach the SQL helper: ${e.message}`); }
})();
