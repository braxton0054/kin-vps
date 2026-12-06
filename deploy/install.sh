#!/usr/bin/env bash
# KINVPS installer. Run as root from the project directory:  sudo ./deploy/install.sh
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run as root (sudo)." >&2; exit 1; }
cd "$(dirname "$0")/.."

command -v cargo >/dev/null || { echo "Rust toolchain missing. Install: curl https://sh.rustup.rs -sSf | sh" >&2; exit 1; }

apt-get update && apt-get install -y build-essential perl pkg-config

echo "==> Building release binary"
cargo build --release

echo "==> Creating user and directories"
id kinvps >/dev/null 2>&1 || useradd --system --home /opt/kinvps --shell /usr/sbin/nologin kinvps
install -d -o root -g root -m 755 /opt/kinvps
install -d -o kinvps -g kinvps -m 700 /var/lib/kinvps
install -d -o root -g kinvps -m 750 /etc/kinvps
install -m 755 target/release/kinvps /opt/kinvps/kinvps

if [ ! -f /etc/kinvps/kinvps.env ]; then
  install -o root -g kinvps -m 640 .env.example /etc/kinvps/kinvps.env
  sed -i 's#^KINVPS_DATA_DIR=.*#KINVPS_DATA_DIR=/var/lib/kinvps#' /etc/kinvps/kinvps.env
  echo "==> Created /etc/kinvps/kinvps.env - EDIT IT before starting the service."
fi

install -m 644 deploy/kinvps.service /etc/systemd/system/kinvps.service
systemctl daemon-reload
systemctl enable kinvps.service
echo "==> Installed. After editing /etc/kinvps/kinvps.env run:  systemctl start kinvps && journalctl -u kinvps -f"
