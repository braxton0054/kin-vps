# KINVPS

Self-hosted web panel (Rust, Axum) to manage **your VPS over SSH**: dashboard, file manager (SFTP) and interactive terminal, behind a login. Red-and-white responsive UI.

## Layout
```
Cargo.toml            dependencies
.env.example          every setting, no secrets
migrations/           SQLite schema (applied automatically at start-up)
src/                  main, config, db, auth, ssh, status, files, terminal, web, error
static/               index.html, app.css, app.js (embedded into the binary)
install.sh            curl installer (systemd + optional Caddy HTTPS)
.github/workflows/    release workflow (Linux, Windows, macOS + checksums)
deploy/               kinvps.service (systemd), Caddyfile (HTTPS)
```

## How it works
- All VPS access (status, SFTP, terminal) goes through SSH (`ssh2`/libssh2). Each request opens a short-lived SSH session; each terminal tab holds its own SSH shell with a PTY.
- Machines are added in the **Servers** page of the web UI and stored in the panel's SQLite database. No server details are read from `.env`.
- Host key is verified on every connection: a pinned SHA-256 fingerprint (per server) or trust-on-first-use (stored per server in the data dir), refusing any later change.
- Login: Argon2id password hashes, random 256-bit session tokens (only their SHA-256 is stored), `HttpOnly` + `Secure` + `SameSite=Strict` cookie, Origin check on all state-changing requests and WebSocket upgrades, lockout after 5 failed logins per IP per 15 min, security headers + CSP. Every API route and the terminal WebSocket require a valid session.
- Secrets live only in the environment file; `Config` has no `Debug` impl and nothing secret is logged. Audit trail (logins, file changes, terminal open/close) goes to SQLite and the journal.

## Requirements (on the VPS)
Ubuntu/Debian with systemd, a domain pointing at the VPS for HTTPS, and Caddy (installed automatically by the `--domain` installer flag). Ports 80/443 open; keep KINVPS itself on `127.0.0.1:8080`.

## Install
1. Point a DNS record at the VPS, then run the installer:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/OWNER/kinvps/main/install.sh | sudo bash -s -- --domain panel.example.com
   ```
   Use `--http` for a plain-HTTP test on a private network, or `--port N` to change the panel port. On first start the panel writes a one-time setup code to `/var/lib/kinvps/setup_code` (also printed by the installer and in the journal); type it into the first-run page to create your admin account. No password is generated for you.
2. Open the panel, sign in, and go to **Servers** to add the machine(s) you want to manage. Login can be a password or a pasted private key; the fingerprint box is optional (leave it empty for trust-on-first-use).
3. The terminal and file manager have exactly the permissions of the SSH account you enter. Use a dedicated, limited account where possible.

`install.sh --uninstall` removes the service and binary but keeps your data; add `--purge` to delete the data and config too.

The service is enabled for boot (`systemctl enable`) and restarts on failure.

## Desktop app and built-in browser
Run `kinvps --desktop` (or `kinvps desktop`, or set `KINVPS_DESKTOP=1`) on Windows or macOS and the panel opens in its own app window — no external browser needed. First launch shows the setup screen where you choose the admin username and password directly in the window: the desktop app needs no `.env` and no setup code (only someone at the machine can open it). The setup code is only for web/server installs, where it proves you own the server. The window contains the panel plus an **embedded browser** (the **Browser** page in the sidebar): type an address or a search, press Enter, and visit sites right inside KINVPS with back/forward/reload/home, bookmarks (☆) and a visited-history list. In the desktop app that pane is a real browser engine (WebView2/WKWebView), so it opens any site. When the panel is opened in a regular browser tab instead, the Browser page falls back to an embedded preview, and sites that refuse to be framed stay blank — use the desktop app for full browsing.

The Browser page is also the GUI viewer for headless servers: **Apps on this server** detects Docker containers, Caddy sites and listening ports on the selected server over SSH (read-only). Opening a Caddy domain goes straight to `https://<domain>`; opening anything else (a published Docker port, a container-only port, or a plain localhost listener) goes through a tunnel the panel opens on its own machine — `127.0.0.1:<local>` forwarded over SSH to that app on the VPS — so localhost-only web GUIs are reachable in the built-in browser even though they are not exposed publicly. Tunnels therefore work when the panel runs on the same PC as the browser you are viewing (the desktop app, recommended); when the panel itself runs on a remote server, use the domain entries, which open directly.

## Operating
- Logs: `journalctl -u kinvps -f`; restart: `sudo systemctl restart kinvps`.
- Extra user: `sudo -u kinvps env $(grep -v '^#' /etc/kinvps/kinvps.env | xargs) /opt/kinvps/kinvps adduser alice`
- Reset password (revokes sessions): same command with `passwd alice`.
- Update: pull new source, `cargo build --release`, `sudo install -m755 target/release/kinvps /opt/kinvps/kinvps`, restart.
- Backup: `/var/lib/kinvps` (SQLite DB and, with TOFU, the stored host key).
- Add or remove machines on the **Servers** page (password or pasted private key, optional pinned fingerprint). The **Overview** page shows all of them live; the picker in the top bar switches every page. Terminals remember the server they were opened on.

## Notes and limits
- File editing is limited to 1 MB UTF-8 files; uploads are capped by `KINVPS_MAX_UPLOAD_MB`; uploads refuse to overwrite existing files.
- Terminal tabs are capped by `KINVPS_MAX_TERMINALS`.
- The UI loads xterm.js from jsDelivr (pinned versions). Vendor the two files into `static/` and adjust the CSP if you need it fully offline.
- If key auth fails with an OpenSSH-format key, create an RSA PEM key instead: `ssh-keygen -t rsa -b 4096 -m PEM`.
- Keep `KINVPS_COOKIE_SECURE=true`; only use `false` for a local HTTP test.
- Accounts, servers and alert settings are managed in the UI now (first-run setup code, **Account** page for password changes, **Alerts** page for Telegram/SMTP and thresholds). Settings saved in the UI override any `ALERT_*` lines in `.env`; `.env` only carries low-level options (bind, data dir, cookie, proxy, upload limits). Alert secrets are stored in the database like server logins and are never sent back to the browser.
