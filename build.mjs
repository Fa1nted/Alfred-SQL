// Builds the Alfred SQL workflow into ./dist/SQL and packages SQL.alfredworkflow.
import { mkdirSync, writeFileSync, copyFileSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const VERSION = "1.2.1";
const BUNDLE = "nl.deproductbuilder.alfredsql";
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const OUT = here("./dist/SQL/");
rmSync(OUT, { recursive: true, force: true });
for (const d of ["bin", "web", "sql.alfredui"]) mkdirSync(join(OUT, d), { recursive: true });

buildSync({ entryPoints: [here("./web/app.src.js")], bundle: true, minify: true, format: "iife", target: "safari15", outfile: join(OUT, "web/app.js"), legalComments: "none" });
buildSync({
  entryPoints: [here("./src/helper.mjs")], bundle: true, platform: "node", format: "esm", target: "node20", outfile: join(OUT, "bin/helper.mjs"), legalComments: "none", minify: true,
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
});
for (const f of ["index.html", "app.css"]) copyFileSync(here(`./web/${f}`), join(OUT, "web", f));
copyFileSync(here("./icon.png"), join(OUT, "icon.png"));
copyFileSync(here("./README.md"), join(OUT, "README.md"));

const run = (args, extra = {}) => ({ type: "script", src: "../bin/sql", args, ...extra });
const on = (triggers, action) => ({ triggers, action });
const ui = {
  log: { level: "error", internal: true },
  variablesconfig: { query: { src: "args[0]", default: "" } },
  window: {
    title: "SQL",
    size: { width: 1180, height: 760 },
    minsize: { width: 820, height: 520 },
    root: {
      type: "view", layout: "border",
      events: [on("launched", run(["start", "{var:query}"]))],
      components: [
        { id: "fallback", type: "label", hidden: true, text: "", colour: "systemRedColor", linebreak: "wordwrap", constraints: { region: "top", insets: { left: 14, top: 10, right: 14, bottom: 10 } } },
        { id: "webview", type: "webkitview", focus: true, constraints: { region: "centre", size: { width: 820, height: 480 } }, events: [on("changed", run(["nav", "{value:self.src}"]))] },
      ],
    },
  },
};
writeFileSync(join(OUT, "sql.alfredui/ui.json"), JSON.stringify(ui, null, 2));

const shim = `#!/bin/zsh --no-rcs
here=\${0:A:h}
# A workflow installed from a downloaded file carries macOS's download tag, and macOS then
# refuses to let Alfred start these scripts directly. Remove that tag from this folder's files.
if zmodload -F zsh/attr b:zgetattr 2>/dev/null; then
  zgetattr $0 com.apple.quarantine _q 2>/dev/null && for f in $here/*(N.); /usr/bin/xattr -d com.apple.quarantine $f 2>/dev/null
elif /usr/bin/xattr -p com.apple.quarantine $0 >/dev/null 2>&1; then
  for f in $here/*(N.); /usr/bin/xattr -d com.apple.quarantine $f 2>/dev/null
fi
# "pass <text>": run by Alfred just before a window opens. Does only the step above.
[[ $1 == pass ]] && { print -rn -- "$2"; exit 0 }
export NODE_NO_WARNINGS=1
for n in /opt/homebrew/bin/node /usr/local/bin/node \${HOME}/.volta/bin/node \${HOME}/.local/share/fnm/aliases/default/bin/node /usr/bin/node; do
  [[ -x $n ]] && exec $n $here/helper.mjs "$@"
done
for d in \${HOME}/.nvm/versions/node/*(N/On[1]); do
  [[ -x $d/bin/node ]] && exec $d/bin/node $here/helper.mjs "$@"
done
print -n '{"update":{"ids":{"fallback":{"hidden":false,"text":"Node.js not found. Install it with: brew install node"}}}}'
`;
writeFileSync(join(OUT, "bin/sql"), shim);
chmodSync(join(OUT, "bin/sql"), 0o755);
// ssh calls this to get an SSH password (see helper: askpass). Same Node lookup as the main shim.
writeFileSync(join(OUT, "bin/askpass"), shim.replace(/print -n .*\n$/, "exit 1\n").replaceAll('helper.mjs "$@"', 'helper.mjs askpass "$@"'));
chmodSync(join(OUT, "bin/askpass"), 0o755);

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const plist = (v, ind = "") => {
  const t = ind + "\t";
  if (typeof v === "boolean") return `${ind}<${v}/>`;
  if (typeof v === "number") return `${ind}<integer>${v}</integer>`;
  if (typeof v === "string") return `${ind}<string>${esc(v)}</string>`;
  if (Array.isArray(v)) return v.length ? `${ind}<array>\n${v.map((x) => plist(x, t)).join("\n")}\n${ind}</array>` : `${ind}<array/>`;
  const ks = Object.keys(v);
  return ks.length ? `${ind}<dict>\n${ks.map((k) => `${t}<key>${esc(k)}</key>\n${plist(v[k], t)}`).join("\n")}\n${ind}</dict>` : `${ind}<dict/>`;
};
const link = (to) => [{ destinationuid: to, modifiers: 0, modifiersubtext: "", vitoclose: false }];
const info = {
  bundleid: BUNDLE, category: "Productivity", createdby: "Fa1nted",
  // PASS clears macOS's download tag from bin/ (if any) before the window starts its scripts.
  connections: { KW: link("PASS"), HK: link("PASS"), PASS: link("UI") },
  description: "Write and run SQL (MySQL, MariaDB, SQLite) in an Alfred window, with syntax colouring, history and saved queries.",
  disabled: false, name: "SQL",
  objects: [
    { config: { argumenttype: 1, keyword: "{var:kw_sql}", skipuniversalaction: true, subtext: "Open the SQL editor · add a saved query's name and a value to run it", text: "SQL", withspace: true }, type: "alfred.workflow.input.keyword", uid: "KW", version: 1 },
    { config: { action: 0, argument: 0, focusedappvariable: false, focusedappvariablename: "", hotkey: 0, hotmod: 0, hotstring: "", leftcursor: false, modsmode: 0, relatedAppsMode: 0 }, type: "alfred.workflow.trigger.hotkey", uid: "HK", version: 2 },
    { config: { concurrently: true, escaping: 0, script: '/bin/zsh ./bin/sql pass "$1"', scriptargtype: 1, scriptfile: "", type: 11 }, type: "alfred.workflow.action.script", uid: "PASS", version: 2 },
    { config: { launchmode: 0, path: "sql.alfredui", stackview: false }, type: "alfred.workflow.userinterface.alfredui", uid: "UI", version: 1 },
  ],
  readme: "See README.md. Needs Node.js (brew install node); SQLite needs Node.js 22.13 or newer.",
  uidata: { KW: { xpos: 30, ypos: 30 }, HK: { xpos: 30, ypos: 160 }, PASS: { xpos: 150, ypos: 90 }, UI: { xpos: 290, ypos: 90 } },
  userconfigurationconfig: [
    { type: "textfield", variable: "kw_sql", label: "Keyword", description: "Opens the SQL editor", config: { default: "sql", placeholder: "", required: false, trim: true } },
  ],
  variablesdontexport: [], version: VERSION, webaddress: "https://github.com/Fa1nted",
};
writeFileSync(join(OUT, "info.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${plist(info)}\n</plist>\n`);
console.log("built", OUT, VERSION);
