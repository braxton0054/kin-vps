# KINVPS

Self-hosted web panel (Rust, Axum) to manage **your VPS over SSH**: dashboard, file manager (SFTP) and interactive terminal, behind a login. Red-and-white responsive UI.

## Layout
```
Cargo.toml            dependencies
.env.example          every setting, no secrets
migrations/           SQLite schema (applied automatically at start-up)
src/                  main, config, db, auth, ssh, status, files, terminal, web, error
static/               index.html, app.css, app.js (embedded into the binary)
deploy/               install.sh, kinvps.service (systemd), Caddyfile (HTTPS)
```

## How it works
- All VPS access (status, SFTP, terminal) goes through SSH (`ssh2`/libssh2). Each request opens a short-lived SSH session; each terminal tab holds its own SSH shell with a PTY.
- Host key is verified on every connection: pinned SHA-256 fingerprint (`VPS_HOST_KEY_SHA256`) or trust-on-first-use (`VPS_HOST_KEY_TOFU=true`), refusing any later change.
- Login: Argon2id password hashes, random 256-bit session tokens (only their SHA-256 is stored), `HttpOnly` + `Secure` + `SameSite=Strict` cookie, Origin check on all state-changing requests and WebSocket upgrades, lockout after 5 failed logins per IP per 15 min, security headers + CSP. Every API route and the terminal WebSocket require a valid session.
- Secrets live only in the environment file; `Config` has no `Debug` impl and nothing secret is logged. Audit trail (logins, file changes, terminal open/close) goes to SQLite and the journal.

## Requirements (on the VPS)
Ubuntu/Debian with systemd, Rust (rustup), `build-essential perl pkg-config`, a domain pointing at the VPS, and Caddy (for HTTPS). Ports 80/443 open; keep KINVPS itself on `127.0.0.1:8080`.

## Install
1. Copy the project to the VPS (e.g. `scp kinvps.zip` then `unzip kinvps.zip && cd kinvps`).
2. Create a dedicated SSH key and authorise it for the account KINVPS will log in as:
   ```bash
   sudo useradd -m -s /bin/bash kinvps-ssh            # or use an existing account
   sudo mkdir -p /etc/kinvps
   sudo ssh-keygen -t ed25519 -N "" -f /etc/kinvps/id_ed25519
   sudo install -d -m 700 -o kinvps-ssh /home/kinvps-ssh/.ssh
   sudo sh -c 'cat /etc/kinvps/id_ed25519.pub >> /home/kinvps-ssh/.ssh/authorized_keys'
   sudo chown kinvps-ssh /home/kinvps-ssh/.ssh/authorized_keys && sudo chmod 600 /home/kinvps-ssh/.ssh/authorized_keys
   ```
   The terminal and file manager have exactly the permissions of that account (give it sudo rights only if you want that).
3. Get the host key fingerprint: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` (copy the `SHA256:...` part).
4. `sudo ./deploy/install.sh`, then edit `/etc/kinvps/kinvps.env`:
   - `VPS_HOST=127.0.0.1`, `VPS_USER=kinvps-ssh`, `VPS_AUTH=key`, `VPS_PRIVATE_KEY_PATH=/etc/kinvps/id_ed25519`
   - `VPS_HOST_KEY_SHA256=SHA256:...`
   - `KINVPS_ADMIN_PASSWORD=` a strong password (12+ chars) for first start
   - `sudo chown root:kinvps /etc/kinvps/id_ed25519 && sudo chmod 640 /etc/kinvps/id_ed25519`
5. `sudo systemctl start kinvps && journalctl -u kinvps -f`. Once the admin exists, **delete `KINVPS_ADMIN_PASSWORD`** from the env file and `sudo systemctl restart kinvps`.
6. HTTPS: install Caddy, put your domain in `deploy/Caddyfile`, copy it to `/etc/caddy/Caddyfile`, `sudo systemctl reload caddy`. Open `https://your-domain`.

The service is enabled for boot (`systemctl enable`) and restarts on failure.

## Operating
- Logs: `journalctl -u kinvps -f`; restart: `sudo systemctl restart kinvps`.
- Extra user: `sudo -u kinvps env $(grep -v '^#' /etc/kinvps/kinvps.env | xargs) /opt/kinvps/kinvps adduser alice`
- Reset password (revokes sessions): same command with `passwd alice`.
- Update: pull new source, `cargo build --release`, `sudo install -m755 target/release/kinvps /opt/kinvps/kinvps`, restart.
- Backup: `/var/lib/kinvps` (SQLite DB and, with TOFU, the stored host key).
- To manage a *different* server, change `VPS_HOST` and the host key fingerprint.

## Notes and limits
- File editing is limited to 1 MB UTF-8 files; uploads are capped by `KINVPS_MAX_UPLOAD_MB`; uploads refuse to overwrite existing files.
- Terminal tabs are capped by `KINVPS_MAX_TERMINALS`.
- The UI loads xterm.js from jsDelivr (pinned versions). Vendor the two files into `static/` and adjust the CSP if you need it fully offline.
- If key auth fails with an OpenSSH-format key, create an RSA PEM key instead: `ssh-keygen -t rsa -b 4096 -m PEM`.
- Keep `KINVPS_COOKIE_SECURE=true`; only use `false` for a local HTTP test.
