#!/usr/bin/env python3
"""Check the local Jasync LAN deployment without displaying credentials."""
import argparse
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
from urllib.error import URLError

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("jasync_deploy_status", ROOT / "scripts/deploy-lan.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private-dir", type=Path, default=Path.home() / ".jasync-lan")
    parser.add_argument("--host", default=deploy.HOST)
    args = parser.parse_args()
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
        state = deploy.prepare(private, env, args.host)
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
        deploy.verify_owner(owner, state)
        deploy.verify_proxy(state)
    print("Base y API en ejecución; autenticación y ruta Nginx local verificadas.")
    print("Esta comprobación no verifica DNS, HTTPS, firewall ni acceso desde dispositivos.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, URLError, subprocess.CalledProcessError) as error:
        print(f"jasync estado: comprobación incompleta ({type(error).__name__}); conserva la configuración y revisa el servicio", file=sys.stderr)
        sys.exit(1)
