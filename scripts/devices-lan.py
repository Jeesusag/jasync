#!/usr/bin/env python3
"""List or explicitly revoke devices in the existing private LAN deployment."""
import argparse
from datetime import datetime
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("jasync_deploy_devices", ROOT / "scripts/deploy-lan.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})\Z")


def validate_inventory(records):
    if not isinstance(records, list) or len(records) > 10000:
        raise RuntimeError("inventario de dispositivos inválido")
    previous = ""
    for record in records:
        if not isinstance(record, dict) or set(record) != {"device_id", "revoked_at"} or not isinstance(record["device_id"], str) or not UUID.fullmatch(record["device_id"]) or record["device_id"] <= previous:
            raise RuntimeError("inventario de dispositivos inválido")
        previous = record["device_id"]
        revoked = record["revoked_at"]
        if revoked is not None:
            if not isinstance(revoked, str) or not TIMESTAMP.fullmatch(revoked):
                raise RuntimeError("inventario de dispositivos inválido")
            try:
                datetime.fromisoformat(revoked.replace("Z", "+00:00"))
            except ValueError as error:
                raise RuntimeError("inventario de dispositivos inválido") from error
    return records


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private-dir", type=Path, default=Path.home() / ".jasync-lan")
    parser.add_argument("--host", default=deploy.HOST)
    parser.add_argument("--vault-name", help="operator label of an additional vault")
    parser.add_argument("--recovery-id", help="select a recovered administrative credential")
    parser.add_argument("--deployment-recovery-id", help="select a recovered initial administrative credential")
    parser.add_argument("--revoke", metavar="DEVICE_UUID")
    parser.add_argument("--confirm-device", metavar="DEVICE_UUID")
    args = parser.parse_args()
    if args.recovery_id is not None and args.vault_name is None:
        raise ValueError("recovery ID requires an additional vault label")
    if (args.revoke is None) != (args.confirm_device is None) or (args.revoke is not None and (not UUID.fullmatch(args.revoke) or args.revoke != args.confirm_device)):
        raise ValueError("para revocar, indica el mismo UUID en --revoke y --confirm-device")
    if sys.platform != "linux" or os.getuid() == 0:
        raise ValueError("ejecuta como el propietario no root en Linux")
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
        deployment_owner = deploy.read_owner(private)
        if deployment_owner is None:
            raise RuntimeError("falta la credencial administrativa privada")
        active_owner = deploy.read_initial_recovery_owner(private, args.deployment_recovery_id) if args.deployment_recovery_id is not None else deployment_owner
        deploy.verify_owner(active_owner, state)
        owner = deploy.read_additional_owner(private, args.vault_name) if args.vault_name is not None else active_owner
        if args.vault_name is not None:
            if owner["vault_id"] == deployment_owner["vault_id"]:
                raise RuntimeError("la credencial adicional apunta a la bóveda inicial")
            if args.recovery_id is not None:
                owner = deploy.read_additional_recovery_owner(private, args.vault_name, args.recovery_id)
            deploy.verify_owner(owner, state)
        compose = ["docker", "compose", "--env-file", str(private / "compose.env"), "-p", deploy.PROJECT, "-f", str(ROOT / "compose.yaml"), "-f", str(private / "compose.override.yaml")]
        admin = compose + ["run", "--rm", "--no-deps", "--entrypoint", "/jasync-admin", "migrate"]
        if args.revoke is not None:
            if args.revoke == owner["device_id"]:
                raise RuntimeError("la identidad administrativa inicial requiere un procedimiento de recuperación separado")
            # The token may be valid even if the device UUID in the local
            # credential was altered. Do not trust it for self-protection until
            # the server confirms which device the token actually identifies.
            deploy.verify_owner_identity(owner, state)
            if args.vault_name is None:
                credential_path = deploy.initial_recovery_path(private, args.deployment_recovery_id) if args.deployment_recovery_id is not None else private / "admin-output" / "owner.jasync-secret.json"
            else:
                credential_path = deploy.additional_recovery_path(private, args.vault_name, args.recovery_id) if args.recovery_id is not None else deploy.additional_owner_path(private, args.vault_name)
            if ":" in str(credential_path) or "\n" in str(credential_path) or "\r" in str(credential_path):
                raise RuntimeError("la ruta de la credencial no se puede montar de forma segura")
            guarded = compose + ["run", "--rm", "--no-deps", "--entrypoint", "/jasync-admin", "--volume", f"{credential_path}:/credential.json:ro", "migrate"]
            deploy.command(guarded + ["revoke", "-vault", owner["vault_id"], "-device", args.revoke, "-issuer", owner["device_id"], "-credential", "/credential.json"], env=env)
            print("Revocación confirmada. El dispositivo puede conservar claves y copias anteriores; esto no rota la clave.")
            return
        result = deploy.command(admin + ["devices", "-vault", owner["vault_id"]], env=env, capture_output=True, text=True)
        records = validate_inventory(json.loads(result.stdout, object_pairs_hook=deploy.origin_config.strict_object))
        print(json.dumps(records, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.CalledProcessError) as error:
        print(f"jasync dispositivos: {type(error).__name__}; revisa la configuración y el resultado antes de reintentar", file=sys.stderr)
        sys.exit(1)
