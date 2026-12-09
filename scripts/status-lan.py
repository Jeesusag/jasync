#!/usr/bin/env python3
"""Check the local Jasync LAN deployment without displaying credentials."""
import argparse
import http.client
import importlib.util
import ipaddress
import os
from pathlib import Path
import secrets
import subprocess
import sys
from urllib.error import URLError

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("jasync_deploy_status", ROOT / "scripts/deploy-lan.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
tls_spec = importlib.util.spec_from_file_location("jasync_status_tls", ROOT / "scripts/enable-lan-tls.py")
tls = importlib.util.module_from_spec(tls_spec)
tls_spec.loader.exec_module(tls)


def verify_origins(api_port: int, origins: list[str]) -> None:
    # Probe the API itself, with no credentials or proxy environment. A random
    # unconfigured origin checks that an accidentally permissive policy fails.
    denied = f"https://jasync-{secrets.token_hex(12)}.invalid"
    for origin, allowed in [(value, True) for value in origins] + [(denied, False)]:
        conn = http.client.HTTPConnection("127.0.0.1", api_port, timeout=5)
        try:
            conn.request("OPTIONS", "/readyz", headers={"Origin": origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type", "Connection": "close"})
            response = conn.getresponse()
            status, actual = response.status, response.getheader("Access-Control-Allow-Origin")
            if allowed and (status != 204 or actual != origin):
                raise RuntimeError("la API no acepta un origen configurado")
            if not allowed and (status != 403 or actual is not None):
                raise RuntimeError("la API no rechazó un origen no configurado")
        finally:
            conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private-dir", type=Path, default=Path.home() / ".jasync-lan")
    parser.add_argument("--host", default=deploy.HOST)
    parser.add_argument("--deployment-recovery-id", help="select a recovered initial administrative credential")
    parser.add_argument("--tls-address", help="dirección IPv4 privada de la ruta HTTPS")
    parser.add_argument("--tls-port", type=int, help="puerto de la ruta HTTPS")
    args = parser.parse_args()
    if (args.tls_address is None) != (args.tls_port is None):
        raise ValueError("indica tanto --tls-address como --tls-port")
    if args.tls_address is not None:
        address = ipaddress.ip_address(args.tls_address)
        networks = tuple(ipaddress.ip_network(value) for value in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
        if address.version != 4 or not any(address in network for network in networks) or not 1 <= args.tls_port <= 65535:
            raise ValueError("indica una dirección IPv4 privada y un puerto válido")
    if sys.platform != "linux" or os.getuid() == 0:
        raise ValueError("ejecuta el diagnóstico como el propietario no root en Linux")
    requested = args.private_dir.absolute()
    private = requested.parent.resolve(strict=True) / requested.name
    if not (private / "deployment.json").is_file():
        raise RuntimeError("el despliegue no está inicializado")
    os.environ.pop("JASYNC_DEPLOY_LOCK_FD", None)
    with deploy.deployment_lock():
        env = {k: v for k, v in os.environ.items() if not k.startswith("JASYNC_")}
        deploy.verify_local_docker(env)
        state = deploy.prepare(private, env, args.host, allow_create=False)
        deploy.verify_project_owner(private, env)
        deploy.verify_existing_volume(env)
        compose = ["docker", "compose", "--env-file", str(private / "compose.env"), "-p", deploy.PROJECT, "-f", str(ROOT / "compose.yaml"), "-f", str(private / "compose.override.yaml")]
        for service in ("db", "api"):
            result = deploy.command(compose + ["ps", "--status", "running", "-q", service], env=env, capture_output=True, text=True)
            if len(result.stdout.splitlines()) != 1:
                raise RuntimeError(f"el servicio {service} no está en ejecución")
        owner = deploy.read_owner(private)
        if owner is None:
            raise RuntimeError("no se encontró la credencial administrativa privada")
        if args.deployment_recovery_id is not None:
            owner = deploy.read_initial_recovery_owner(private, args.deployment_recovery_id)
        deploy.verify_owner(owner, state)
        deploy.verify_proxy(state)
        origins = deploy.origin_config.read(private)
        verify_origins(state["api_port"], origins)
        if args.tls_address is not None:
            tls.check_https(str(address), args.tls_port, state["host"])
    print("Base y API en ejecución; autenticación y ruta Nginx local verificadas.")
    print(f"Política CORS local comprobada para {len(origins)} origen(es) configurado(s) y un origen no permitido.")
    if args.tls_address is not None:
        print("HTTPS privado responde y el servidor confía en el certificado para el nombre configurado.")
        print("Esta comprobación no verifica DNS, firewall, WSS ni acceso y confianza desde dispositivos.")
    else:
        print("Esta comprobación no verifica DNS, HTTPS, firewall ni acceso desde dispositivos.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, URLError, subprocess.CalledProcessError) as error:
        print(f"jasync estado: comprobación incompleta ({type(error).__name__}); conserva la configuración y revisa el servicio", file=sys.stderr)
        sys.exit(1)
