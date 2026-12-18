# SQL for Alfred 6

Write and run SQL from an Alfred window: MySQL, MariaDB and SQLite, with syntax colouring, autocomplete, a schema tree, history and saved queries. Version 1.2.1.

**Download:** [SQL.alfredworkflow](https://github.com/Fa1nted/Alfred-SQL/raw/main/SQL.alfredworkflow), then double-click it to install in Alfred.

## Use
- `sql` opens the editor (you can also set a hotkey in the workflow). ⌘↩ runs the query, or only the selected part. ⇧⌘F formats it.
- **Schema** (the first tab): databases, tables, views and columns with their types and primary keys, like MySQL Workbench. Click to expand, double-click a table or column to insert its name, ▶ rows shows the first 100 rows.
- **History** and **Saved** are the other tabs. ⌘K filters or searches the open tab. ⌘S saves the current query under a name.
- Saved queries can hold placeholders such as `WHERE email = {email}`. Fill them in above the results, or from Alfred: `sql orders jane@example.com` opens the saved query whose name starts with "orders", fills in the value and runs it.
- Results: click a cell and ⌘C to copy it, ⇧⌘C copies everything as a table (pastes into Numbers, Excel, Slack), ⌘E saves a CSV in Downloads.
- ⌘1 to ⌘9 switch connection. ⌘, opens Settings. ⌘W closes the window.

## Connections
- **MySQL Workbench:** your saved connections appear automatically, including SSH tunnels, sockets and their TLS settings. Edit those in Workbench.
- **Add your own** in Settings: MySQL or MariaDB by host/IP, port, user and password, a socket path, or a SQLite file. Paste a connection URL (`mysql://user:password@host:3306/db?ssl-mode=REQUIRED`) to fill in the form. **Test connection** tries it before you save; **Edit** changes it later.
- **TLS:** *If the server offers it* (default, like Workbench), *Required*, *Required + verify certificate* (checks the server's certificate and host name; add the CA file for cloud databases such as AWS RDS, Azure or DigitalOcean), or *Off*. The status bar shows how the current connection travels: SSH tunnel, TLS verified, TLS not verified, on this Mac, or **Not encrypted** (in red).
- **SSH tunnels** use your Mac's `ssh` with your keys, `~/.ssh/config` and `known_hosts`. A key (ssh-agent or a key file) is best; an SSH password works too. A server ssh doesn't trust yet is refused: connect once in Terminal to check and accept its fingerprint.
- **SQLite** needs Node.js 22.13 or newer.

## Security and privacy

**Where things are stored**
| What | Where |
|---|---|
| Passwords you enter here (database and SSH) | macOS Keychain, items named "AlfredSQL". They are handed to the Keychain through standard input, never on a command line. |
| Passwords of Workbench connections | Read from Workbench's own Keychain items; not copied. |
| Connection details (host, port, user, database, SSH host and user, key file path, TLS mode, CA file path), "Allow writing" per connection, preferences | `~/Library/Application Support/AlfredSQL/settings.json` (only your user account can read it) |
| History, saved queries, the query in the editor | Same folder: `history.jsonl`, `saved.json`, `settings.json`. Query text only: never results, and never the values you fill in for `{placeholders}`. History can be kept, kept for 30 days, or switched off in Settings. |
| A log for troubleshooting | Same folder: `sql.log`. No passwords, queries or database error texts. |
| CSV exports | Your Downloads folder |

Nothing is stored inside the workflow itself, so sharing the workflow shares none of your connections or history. The workflow sends nothing anywhere except to the databases you set up: no analytics, no update checks.

**Safeguards**
- **Read-only by default.** Only SELECT, SHOW, DESCRIBE, EXPLAIN and the like run, and the database session itself is read-only (MySQL/MariaDB `SET SESSION TRANSACTION READ ONLY`, SQLite opened read-only). Also blocked while read-only: `SELECT … INTO OUTFILE`, `LOAD_FILE()`, `FOR UPDATE` / `FOR SHARE`, lock functions, `SLEEP()` and `BENCHMARK()`.
- **Writing** is allowed per connection in Settings. Even then, every UPDATE, INSERT, DELETE or schema change shows the statement and asks before it runs.
- **Placeholders** are bound by the database driver (prepared statements), never pasted into the SQL, so a value can't change the query.
- Queries without a LIMIT get one (500 rows by default) and a timeout (30 seconds by default).
- **Passwords are only sent encrypted.** MySQL 8's password check is never done in a way that exposes the password on the network: without TLS it only works through an SSH tunnel, a socket or on this Mac.
- **The helper** (the background process behind the window) listens on 127.0.0.1 only, on a random port, and every request needs a random 48-character key; it rejects other host names and sets a strict Content Security Policy. SSH tunnels and database connections close within a minute of closing the window, and the helper stops after 5 idle minutes.
- **SSH passwords** reach `ssh` through `SSH_ASKPASS` with a one-time code, so they never appear in a process list or environment. The helper only answers password prompts, never "trust this host?" questions.

**Good to know**
- **Use a database user that can only SELECT** for anything important. The workflow's read-only mode is a safety net; database permissions are the real guarantee.
- **Keychain prompts:** macOS asks before the workflow may read a Workbench password. Choose **Allow** (once per start) rather than **Always Allow**: "Always Allow" lets any program that uses the `security` command read that item without asking. The same applies to the "AlfredSQL" items, as for any command-line tool on macOS.
- Anyone who can use your Mac while you are logged in can use your connections, like with Workbench.

## Needs
Alfred 6 with the Powerpack and Node.js (`brew install node`).

## Building from source
```sh
npm install
node build.mjs          # writes dist/SQL/ (the workflow folder)
cd dist/SQL && zip -qr ../SQL.alfredworkflow .
python3 test/run.py     # end-to-end tests; needs MariaDB on 127.0.0.1:3307 (see the top of the file)
```
`src/helper.mjs` is the local helper (connections, SSH tunnels, queries), `web/` the editor page, `build.mjs` generates `info.plist` and the Alfred UI file.
