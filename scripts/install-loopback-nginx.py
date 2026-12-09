#!/usr/bin/env python3
"""Install an isolated loopback-only Nginx route for the experimental API."""
import argparse
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

DESTINATION = Path("/etc/nginx/conf.d/jasync-lan-loopback.conf")


def render(host: str, port: int, api_port: int) -> str:
    if len(host) > 253 or not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+", host):
        raise ValueError("invalid hostname")
    if not (2000 <= port <= 65535 and 2000 <= api_port <= 65535 and port != api_port):
        raise ValueError("invalid local ports")
    return f'''# Jasync experimental: local diagnostics only; no public HTTP listener.
map $http_upgrade $jasync_lan_connection_upgrade {{
    default upgrade;
    '' close;
}}
server {{
    listen 127.0.0.1:{port};
    server_name {host};
    client_max_body_size 36m;
    location / {{
        proxy_pass http://127.0.0.1:{api_port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $jasync_lan_connection_upgrade;
        proxy_read_timeout 120s;
        proxy_buffering off;
    }}
}}
'''


def install(destination: Path, config: str) -> None:
    if destination.is_symlink():
        raise RuntimeError("existing Nginx configuration is a symlink; inspect it manually")
    if destination.exists():
        existing_fd = os.open(destination, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(existing_fd, "r", encoding="utf-8") as existing:
            prior = existing.read()
        if prior != config:
            raise RuntimeError("Nginx configuration already exists and differs; no file was replaced")
        subprocess.run(["nginx", "-t"], check=True)
        subprocess.run(["systemctl", "reload", "nginx"], check=True)
        return
    fd, temporary = tempfile.mkstemp(prefix=".jasync-pending-", dir=destination.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            os.fchmod(output.fileno(), 0o644)
            output.write(config)
            output.flush()
            os.fsync(output.fileno())
        # Publish a complete file without replacing anything created meanwhile.
        os.link(temporary, destination, follow_symlinks=False)
        info = destination.lstat()
        try:
            subprocess.run(["nginx", "-t"], check=True)
        except BaseException:
            try:
                current = destination.lstat()
                if (current.st_dev, current.st_ino) == (info.st_dev, info.st_ino) and destination.read_text(encoding="utf-8") == config:
                    destination.unlink()
            except FileNotFoundError:
                pass
            raise
    finally:
        os.unlink(temporary)
    subprocess.run(["systemctl", "reload", "nginx"], check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--api-port", type=int, required=True)
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise ValueError("run this Nginx installation step with sudo")
    install(DESTINATION, render(args.host, args.port, args.api_port))
    print("Loopback Nginx route configured. HTTPS and LAN access were not checked.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"jasync nginx: {error}", file=sys.stderr)
        sys.exit(1)
