#!/usr/bin/env python3
"""Enable HTTPS on one private address after certificate provisioning."""
import argparse
import http.client
import importlib.util
import ipaddress
import os
from pathlib import Path
import socket
import ssl
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("jasync_deploy", ROOT / "scripts/deploy-lan.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


def check_https(address: str, port: int, host: str) -> None:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cafile="/etc/ssl/certs/ca-certificates.crt")
    with socket.create_connection((address, port), timeout=5) as raw:
        with context.wrap_socket(raw, server_hostname=host) as tls:
            tls.sendall(f"GET /readyz HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n".encode("ascii"))
            response = http.client.HTTPResponse(tls)
            response.begin()
            if response.status != 204:
                raise RuntimeError("HTTPS readiness check failed")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--address", required=True)
    parser.add_argument("--port", required=True, type=int)
    parser.add_argument("--certificate", required=True)
    parser.add_argument("--key", required=True)
    parser.add_argument("--private-dir", type=Path, default=Path.home() / ".jasync-lan")
    parser.add_argument("--host", default=deploy.HOST)
    args = parser.parse_args()
    if sys.platform != "linux" or os.getuid() == 0:
        raise ValueError("run as the non-root deployment owner on Linux")
    address = ipaddress.ip_address(args.address)
    allowed = tuple(ipaddress.ip_network(value) for value in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
    if address.version != 4 or not any(address in network for network in allowed) or not 2000 <= args.port <= 65535 or args.port == 8443:
        raise ValueError("select an RFC1918 IPv4 address and an available port above 2000 other than 8443")
    # Unlike the deployment bootstrap, a standalone TLS operation must never
    # accept a lock descriptor inherited from its caller.
    os.environ.pop("JASYNC_DEPLOY_LOCK_FD", None)
    with deploy.deployment_lock():
        enable(args, address)


def enable(args, address):
    requested = args.private_dir.absolute()
    private = requested.parent.resolve(strict=True) / requested.name
    if not (private / "deployment.json").is_file():
        raise RuntimeError("deployment is not initialized; no files were changed")
    env = {k: v for k, v in os.environ.items() if not k.startswith("JASYNC_")}
    deploy.verify_local_docker(env)
    state = deploy.prepare(private, env, args.host, allow_create=False)
    deploy.verify_project_owner(private, env)
    deploy.verify_existing_volume(env)
    deploy.verify_proxy(state)
    deploy.command(["sudo", "/usr/bin/python3", str(ROOT / "scripts/install-lan-tls.py"), "--host", state["host"], "--address", str(address), "--port", str(args.port), "--api-port", str(state["api_port"]), "--certificate", args.certificate, "--key", args.key], env=env)
    check_https(str(address), args.port, state["host"])
    print(f"HTTPS responds at https://{state['host']}:{args.port}/ on the selected private address.")
    print("Verify local DNS, firewall, device trust, CORS and WSS before use; Jasync remains experimental.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.CalledProcessError) as error:
        print(f"jasync LAN TLS: {error}; the route may already be active, preserve configuration and inspect the error", file=sys.stderr)
        sys.exit(1)
