#!/usr/bin/env python3
"""Install an explicitly addressed HTTPS route after certificate provisioning."""
import argparse
import importlib.util
import ipaddress
import os
from pathlib import Path
import re
import socket
import subprocess
import sys

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("jasync_loopback_nginx", HERE / "install-loopback-nginx.py")
nginx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(nginx)
DESTINATION = Path("/etc/nginx/conf.d/jasync-lan-tls.conf")
PRIVATE_NETS = tuple(ipaddress.ip_network(network) for network in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
SAFE_PATH = re.compile(r"/[A-Za-z0-9_./-]+\Z")


def validate(host: str, address: str, port: int, api_port: int, certificate: str, key: str) -> None:
    # Reuse the existing strict hostname and port validation.
    nginx.render(host, port, api_port)
    if port == 8443:
        raise ValueError("port 8443 is reserved for another service")
    ip = ipaddress.ip_address(address)
    if ip.version != 4 or not any(ip in network for network in PRIVATE_NETS):
        raise ValueError("listen address must be an RFC1918 IPv4 address")
    for path in (certificate, key):
        if not SAFE_PATH.fullmatch(path) or not Path(path).is_file():
            raise ValueError("certificate and key must be existing absolute paths without special characters")


def verify_certificate(host: str, certificate: str, key: str) -> None:
    # OpenSSL performs standard chain, hostname and key checks. Capture output
    # so private material is never sent to the terminal or logs.
    env = {k: v for k, v in os.environ.items() if k not in ("SSL_CERT_FILE", "SSL_CERT_DIR", "OPENSSL_CONF", "OPENSSL_MODULES")}
    chain = subprocess.run(["openssl", "verify", "-purpose", "sslserver", "-untrusted", certificate, certificate], env=env, capture_output=True, check=False)
    verify = subprocess.run(["openssl", "verify", "-purpose", "sslserver", "-verify_hostname", host, "-untrusted", certificate, certificate], env=env, capture_output=True, check=False)
    valid = subprocess.run(["openssl", "x509", "-in", certificate, "-checkend", "86400", "-noout"], env=env, capture_output=True, check=False)
    public_cert = subprocess.run(["openssl", "x509", "-in", certificate, "-pubkey", "-noout"], env=env, capture_output=True, check=False)
    public_key = subprocess.run(["openssl", "pkey", "-in", key, "-passin", "pass:", "-pubout"], env=env, capture_output=True, check=False)
    if valid.returncode != 0:
        reason = "certificate expiry or parsing verification failed"
    elif chain.returncode != 0:
        reason = "certificate chain verification failed"
    elif verify.returncode != 0:
        reason = "certificate hostname verification failed"
    elif public_cert.returncode != 0 or public_key.returncode != 0 or not public_cert.stdout or public_cert.stdout != public_key.stdout:
        reason = "certificate key verification failed"
    else:
        return
    raise RuntimeError(reason + "; no Nginx file was changed")


def render(host: str, address: str, port: int, api_port: int, certificate: str, key: str) -> str:
    return f'''# Jasync experimental: HTTPS bound to an explicitly selected private address.
server {{
    listen {address}:{port} ssl;
    server_name {host};
    ssl_certificate {certificate};
    ssl_certificate_key {key};
    ssl_protocols TLSv1.2 TLSv1.3;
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


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", required=True)
    parser.add_argument("--address", required=True)
    parser.add_argument("--port", required=True, type=int)
    parser.add_argument("--api-port", required=True, type=int)
    parser.add_argument("--certificate", required=True)
    parser.add_argument("--key", required=True)
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise ValueError("run this Nginx installation step with sudo")
    validate(args.host, args.address, args.port, args.api_port, args.certificate, args.key)
    verify_certificate(args.host, args.certificate, args.key)
    config = render(args.host, args.address, args.port, args.api_port, args.certificate, args.key)
    if not DESTINATION.exists() and not DESTINATION.is_symlink():
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind((args.address, args.port))
    nginx.install(DESTINATION, config)
    print("Private-address HTTPS route configured; verify DNS, firewall, TLS and WSS from each device.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"jasync TLS: {error}", file=sys.stderr)
        sys.exit(1)
