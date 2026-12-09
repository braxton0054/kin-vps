#!/usr/bin/env bash
# KIN VPS installer (Linux, systemd).
#
#   curl -fsSL https://raw.githubusercontent.com/OWNER/kinvps/main/install.sh | sudo bash
#   curl -fsSL https://raw.githubusercontent.com/OWNER/kinvps/main/install.sh | sudo bash -s -- --domain panel.example.com
#
# Options:
#   --domain NAME    serve over HTTPS with automatic certificates (installs Caddy)
#   --http           listen on all interfaces over plain HTTP (testing on a private network only)
#   --port N         panel port (default 8080)
#   --version vX.Y.Z install a specific release (default: latest)
#   --no-service     only install the binary, do not create the service
#   --uninstall      remove the service and binary (keeps your data)
#   --purge          with --uninstall: also delete data and config
set -euo pipefail

REPO="${KINVPS_REPO:-OWNER/kinvps}"   # <- set to your GitHub "user/repo"
BASE_URL="${KINVPS_BASE_URL:-}"       # mirror / testing override (folder holding the release files)
VERSION="latest"
DOMAIN=""
PORT="8080"
PUBLIC_HTTP=0
NO_SERVICE=0
UNINSTALL=0
PURGE=0
PREFIX="/opt/kinvps"
DATA="/var/lib/kinvps"
CONF="/etc/kinvps"

say()  { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mWARNING:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --domain)     [ $# -ge 2 ] || die "--domain needs a value"; DOMAIN="$2"; shift ;;
    --port)       [ $# -ge 2 ] || die "--port needs a value"; PORT="$2"; shift ;;
    --version)    [ $# -ge 2 ] || die "--version needs a value"; VERSION="$2"; shift ;;
    --http)       PUBLIC_HTTP=1 ;;
    --no-service) NO_SERVICE=1 ;;
    --uninstall)  UNINSTALL=1 ;;
    --purge)      PURGE=1 ;;
    -h|--help)    sed -n '2,19p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)            die "unknown option: $1" ;;
  esac
  shift
done

[ "$(id -u)" -eq 0 ] || die "run as root, for example: curl -fsSL <url> | sudo bash"
[ "$(uname -s)" = "Linux" ] || die "this installer supports Linux only"
case "$PORT" in ''|*[!0-9]*) die "--port must be a number" ;; esac
if [ -n "$DOMAIN" ]; then
  case "$DOMAIN" in *[!A-Za-z0-9.-]*|.*|*.) die "--domain looks invalid: $DOMAIN" ;; esac
  [ "$PUBLIC_HTTP" -eq 0 ] || die "use either --domain or --http, not both"
fi

# ---------- uninstall ----------
if [ "$UNINSTALL" -eq 1 ]; then
  say "Removing KIN VPS"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl disable --now kinvps.service >/dev/null 2>&1 || true
    rm -f /etc/systemd/system/kinvps.service
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  rm -rf "$PREFIX"
  if [ "$PURGE" -eq 1 ]; then
    rm -rf "$DATA" "$CONF"
    userdel kinvps >/dev/null 2>&1 || true
    say "Deleted data and config"
  else
    say "Kept $DATA and $CONF (use --uninstall --purge to delete them)"
  fi
  say "Done. If you installed Caddy for HTTPS, it was left in place."
  exit 0
fi

# ---------- checks ----------
for c in curl tar sha256sum; do command -v "$c" >/dev/null 2>&1 || die "missing required tool: $c"; done
if [ "$NO_SERVICE" -eq 0 ]; then
  [ -d /run/systemd/system ] || die "systemd was not detected. Use --no-service to install only the binary."
fi
case "$(uname -m)" in
  x86_64|amd64)  ARCH="x86_64" ;;
  aarch64|arm64) ARCH="aarch64" ;;
  *) die "unsupported CPU: $(uname -m)" ;;
esac

# ---------- download ----------
if [ -n "$BASE_URL" ]; then
  URL="$BASE_URL"
elif [ "$VERSION" = "latest" ]; then
  URL="https://github.com/$REPO/releases/latest/download"
else
  URL="https://github.com/$REPO/releases/download/$VERSION"
fi
ASSET="kinvps-linux-${ARCH}.tar.gz"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

say "Downloading $ASSET"
curl -fsSL "$URL/$ASSET" -o "$TMP/$ASSET" || die "download failed: $URL/$ASSET"
curl -fsSL "$URL/SHA256SUMS" -o "$TMP/SHA256SUMS" || die "download failed: $URL/SHA256SUMS"
say "Verifying checksum"
( cd "$TMP" && grep " $ASSET\$" SHA256SUMS | sha256sum -c - >/dev/null ) || die "checksum does not match - refusing to install"
tar -xzf "$TMP/$ASSET" -C "$TMP" kinvps || die "could not unpack $ASSET"

install -d -m 755 "$PREFIX"
install -m 755 "$TMP/kinvps" "$PREFIX/kinvps"
INSTALLED="$("$PREFIX/kinvps" --version 2>/dev/null || echo "kinvps (unknown version)")"
say "Installed $INSTALLED to $PREFIX/kinvps"

if [ "$NO_SERVICE" -eq 1 ]; then
  say "Binary only. Run it with:  KINVPS_DATA_DIR=./data KINVPS_ADMIN_PASSWORD=choose-a-password $PREFIX/kinvps"
  exit 0
fi

# ---------- user, folders, config ----------
id kinvps >/dev/null 2>&1 || useradd --system --home "$PREFIX" --shell /usr/sbin/nologin kinvps
install -d -o kinvps -g kinvps -m 700 "$DATA"
install -d -o root -g kinvps -m 750 "$CONF"

FRESH=0
ADMIN_PASS=""
if [ ! -f "$CONF/kinvps.env" ]; then
  FRESH=1
  ADMIN_PASS="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 20 || true)"
  [ "${#ADMIN_PASS}" -ge 16 ] || die "could not generate a password"
  if [ -n "$DOMAIN" ]; then BIND="127.0.0.1:$PORT"; SECURE=true;  TRUST=true
  elif [ "$PUBLIC_HTTP" -eq 1 ]; then BIND="0.0.0.0:$PORT"; SECURE=false; TRUST=false
  else BIND="127.0.0.1:$PORT"; SECURE=false; TRUST=false; fi
  umask 027
  cat > "$CONF/kinvps.env" <<ENV
KINVPS_BIND=$BIND
KINVPS_DATA_DIR=$DATA
KINVPS_COOKIE_SECURE=$SECURE
KINVPS_TRUST_PROXY=$TRUST
KINVPS_ADMIN_USER=admin
KINVPS_ADMIN_PASSWORD=$ADMIN_PASS
ENV
  chown root:kinvps "$CONF/kinvps.env"
  chmod 640 "$CONF/kinvps.env"
else
  say "Keeping your existing $CONF/kinvps.env"
  PORT="$(sed -n 's/^KINVPS_BIND=.*:\([0-9][0-9]*\)$/\1/p' "$CONF/kinvps.env" | head -n1)"
  PORT="${PORT:-8080}"
fi

cat > /etc/systemd/system/kinvps.service <<UNIT
[Unit]
Description=KIN VPS - server management panel
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=kinvps
Group=kinvps
WorkingDirectory=$PREFIX
EnvironmentFile=$CONF/kinvps.env
ExecStart=$PREFIX/kinvps
Restart=on-failure
RestartSec=3

# Hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=true
LockPersonality=true
MemoryDenyWriteExecute=true

[Install]
WantedBy=multi-user.target
UNIT

# ---------- HTTPS with Caddy (optional) ----------
if [ -n "$DOMAIN" ]; then
  if ! command -v caddy >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1; then
      say "Installing Caddy (automatic HTTPS)"
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -qq
      apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https gpg >/dev/null
      curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
      curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
      apt-get update -qq
      apt-get install -y -qq caddy >/dev/null
    else
      warn "Caddy is not installed and this system has no apt. Install Caddy yourself and proxy $DOMAIN to 127.0.0.1:$PORT"
    fi
  fi
  if command -v caddy >/dev/null 2>&1; then
    mkdir -p /etc/caddy
    touch /etc/caddy/Caddyfile
    if ! grep -q "^$DOMAIN {" /etc/caddy/Caddyfile; then
      cat >> /etc/caddy/Caddyfile <<CADDY

# added by the KIN VPS installer
$DOMAIN {
	encode zstd gzip
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Robots-Tag "noindex"
	}
	reverse_proxy 127.0.0.1:$PORT
}
CADDY
    fi
    systemctl enable caddy >/dev/null 2>&1 || true
    systemctl restart caddy
    if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
      ufw allow 80,443/tcp >/dev/null
    fi
  fi
fi

# ---------- start ----------
say "Starting the service"
systemctl daemon-reload
systemctl enable kinvps.service >/dev/null 2>&1
systemctl restart kinvps.service

for _ in $(seq 1 30); do
  if curl -fs -o /dev/null "http://127.0.0.1:$PORT/"; then UP=1; break; fi
  UP=0; sleep 1
done
[ "$UP" -eq 1 ] || die "the panel did not start. See: journalctl -u kinvps -n 50"

# the first-run password is only needed once; the admin account now exists
if [ "$FRESH" -eq 1 ]; then
  sed -i '/^KINVPS_ADMIN_PASSWORD=/d' "$CONF/kinvps.env"
fi

# ---------- summary ----------
echo
say "KIN VPS is running."
if [ -n "$DOMAIN" ]; then
  echo "   Open:      https://$DOMAIN   (the domain's DNS record must point to this server)"
elif [ "$PUBLIC_HTTP" -eq 1 ]; then
  IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  echo "   Open:      http://${IP:-YOUR-SERVER-IP}:$PORT"
  warn "plain HTTP: passwords travel unencrypted. Use --domain for HTTPS."
else
  echo "   The panel listens on this server only. From your computer run:"
  echo "       ssh -L $PORT:127.0.0.1:$PORT YOUR-USER@THIS-SERVER"
  echo "   then open  http://localhost:$PORT"
  echo "   (or reinstall with --domain panel.example.com for public HTTPS)"
fi
if [ "$FRESH" -eq 1 ]; then
  echo
  echo "   Username:  admin"
  echo "   Password:  $ADMIN_PASS      <- shown once, save it now"
fi
echo
echo "   Next: sign in, open the Servers page and add the machines you want to manage."
echo "   Reset a password:  sudo -u kinvps KINVPS_DATA_DIR=$DATA $PREFIX/kinvps passwd admin"
echo "   Logs:              journalctl -u kinvps -f"
echo "   Update:            re-run this installer"
echo "   Uninstall:         re-run it with --uninstall"
