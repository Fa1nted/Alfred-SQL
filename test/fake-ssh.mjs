#!/usr/bin/env node
// Test stand-in for ssh: honours -L 127.0.0.1:LP:HOST:PORT by forwarding locally.
//   fail.test -> name error; pw.test -> needs password "sshpw" via SSH_ASKPASS (BatchMode=yes means: denied)
import net from "node:net";
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const a = process.argv.slice(2);
appendFileSync(process.env.FAKE_SSH_LOG, a.join(" ") + ` | askpass=${process.env.SSH_ASKPASS ? "yes" : "no"} env=${JSON.stringify(Object.keys(process.env).filter((k) => /PASS|SQLA_ASK/.test(k)))}\n`);
const target = a.at(-1);
if (target.includes("fail.test")) { console.error("ssh: Could not resolve hostname fail.test"); process.exit(255); }
if (target.includes("pw.test")) {
  if (a.includes("BatchMode=yes") || !process.env.SSH_ASKPASS) { console.error(`${target}: Permission denied (publickey,password).`); process.exit(255); }
  let got = "";
  try { got = execFileSync(process.env.SSH_ASKPASS, [`${target}'s password: `], { env: process.env, encoding: "utf8" }).replace(/\n$/, ""); } catch {}
  let again = "ok"; try { execFileSync(process.env.SSH_ASKPASS, [`${target}'s password: `], { env: process.env, encoding: "utf8" }); again = "REUSED"; } catch { again = "one-time"; }
  let hostq = "refused"; try { execFileSync(process.env.SSH_ASKPASS, ["Are you sure you want to continue connecting (yes/no)? "], { env: process.env, encoding: "utf8" }); hostq = "ANSWERED"; } catch {}
  appendFileSync(process.env.FAKE_SSH_LOG, `askpass result: ${got === "sshpw" ? "correct" : "wrong"} nonce=${again} hostkey-question=${hostq}\n`);
  if (got !== "sshpw") { console.error(`${target}: Permission denied (publickey,password).`); process.exit(255); }
}
const [, lp, host, port] = a[a.indexOf("-L") + 1].split(":");
net.createServer((c) => { const s = net.connect(Number(port), host); c.pipe(s); s.pipe(c); s.on("error", () => c.destroy()); c.on("error", () => s.destroy()); }).listen(Number(lp), "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
