#!/usr/bin/env python3
"""Build a Debian .deb for KINVPS without dpkg-deb (works in CI anywhere).

Usage:
    python3 packaging/make_deb.py --binary target/release/kinvps \
        --arch amd64 --out dist/kinvps_1.0.0_amd64.deb

The .deb contains:
  /usr/bin/kinvps                     the panel binary
  /usr/lib/systemd/system/kinvps.service
  /etc/kinvps/kinvps.env              default config (conffile)
  /usr/share/doc/kinvps/README.md     if present
Maintainer scripts create the kinvps system user and data dirs, and
enable+start the service when systemd is running.
"""
import argparse
import hashlib
import io
import os
import re
import sys
import tarfile


def tar_xz(members):
    """members: list of (arcname, bytes, mode) -> xz-compressed tar bytes."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:xz") as tf:
        # Include directory entries so dpkg can unpack into a clean system.
        seen = set()
        for name, data, mode in members:
            parts = name.lstrip("./").split("/")
            for i in range(1, len(parts)):
                d = "./" + "/".join(parts[:i])
                if d in seen:
                    continue
                seen.add(d)
                di = tarfile.TarInfo(d + "/")
                di.type = tarfile.DIRTYPE
                di.mode = 0o755
                di.mtime = 0
                di.uid = di.gid = 0
                di.uname = di.gname = "root"
                tf.addfile(di)
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = mode
            info.mtime = 0
            info.uid = info.gid = 0
            info.uname = info.gname = "root"
            tf.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def ar_member(name, data, mtime=0):
    header = f"{name:<16}{mtime:<12}{0:<6}{0:<6}{0o100644:<8}{len(data):<10}`\n"
    out = header.encode()
    out += data
    if len(data) % 2:
        out += b"\n"
    return out


def md5sums(files):
    lines = []
    for arcname, data in files:
        lines.append(f"{hashlib.md5(data).hexdigest()}  {arcname}")
    return ("\n".join(lines) + "\n").encode()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--binary", required=True)
    ap.add_argument("--arch", required=True, choices=["amd64", "arm64"])
    ap.add_argument("--out", required=True)
    ap.add_argument("--version", default=None)
    ap.add_argument("--service", default="packaging/kinvps.service")
    ap.add_argument("--env-file", default="packaging/kinvps.env")
    ap.add_argument("--readme", default="README.md")
    args = ap.parse_args()

    version = args.version
    if not version:
        with open("Cargo.toml") as f:
            m = re.search(r'(?m)^version\s*=\s*"([^"]+)"', f.read())
        version = m.group(1) if m else "0.0.0"

    with open(args.binary, "rb") as f:
        binary = f.read()
    with open(args.service, "rb") as f:
        service = f.read()
    with open(args.env_file, "rb") as f:
        env_file = f.read()

    data_files = [
        ("./usr/bin/kinvps", binary, 0o755),
        ("./usr/lib/systemd/system/kinvps.service", service, 0o644),
        ("./etc/kinvps/kinvps.env", env_file, 0o644),
    ]
    if os.path.exists(args.readme):
        with open(args.readme, "rb") as f:
            data_files.append(("./usr/share/doc/kinvps/README.md", f.read(), 0o644))

    installed_kb = sum((len(d) + 1023) // 1024 for _, d, _ in data_files)
    control = f"""Package: kinvps
Version: {version}
Section: net
Priority: optional
Architecture: {args.arch}
Maintainer: KINVPS Contributors
Installed-Size: {installed_kb}
Depends: libc6 (>= 2.31), zlib1g
Description: KINVPS - self-hosted VPS manager
 Desktop-style web panel (and optional desktop app) to manage VPS
 servers over SSH: files, terminal, Docker, services, metrics,
 alerts, built-in browser and media streaming.
"""
    postinst = b"""#!/bin/sh
set -e
if ! getent group kinvps >/dev/null; then
  addgroup --system kinvps
fi
if ! id kinvps >/dev/null 2>&1; then
  adduser --system --ingroup kinvps --home /var/lib/kinvps --no-create-home --disabled-login kinvps
fi
mkdir -p /var/lib/kinvps /etc/kinvps
chown kinvps:kinvps /var/lib/kinvps
chmod 750 /var/lib/kinvps
if [ -f /etc/kinvps/kinvps.env ]; then
  chown root:kinvps /etc/kinvps/kinvps.env
  chmod 640 /etc/kinvps/kinvps.env
fi
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload || true
  systemctl enable kinvps.service >/dev/null 2>&1 || true
  systemctl restart kinvps.service || true
fi
exit 0
"""
    prerm = b"""#!/bin/sh
set -e
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  systemctl stop kinvps.service >/dev/null 2>&1 || true
fi
exit 0
"""

    control_files = [
        ("./control", control.encode(), 0o644),
        ("./md5sums", md5sums([(n, d) for n, d, _ in data_files]), 0o644),
        ("./conffiles", b"/etc/kinvps/kinvps.env\n", 0o644),
        ("./postinst", postinst, 0o755),
        ("./prerm", prerm, 0o755),
    ]

    deb = b"!<arch>\n"
    deb += ar_member("debian-binary", b"2.0\n")
    deb += ar_member("control.tar.xz", tar_xz(control_files))
    deb += ar_member("data.tar.xz", tar_xz(data_files))

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "wb") as f:
        f.write(deb)
    print(f"wrote {args.out} ({len(deb)} bytes, version {version}, arch {args.arch})")


if __name__ == "__main__":
    main()
