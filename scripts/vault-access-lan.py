#!/usr/bin/env python3
"""Disable or recover access to an explicitly selected experimental LAN vault."""
import argparse
import importlib.util
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("jasync_deploy_vault_access", ROOT / "scripts/deploy-lan.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["disable", "recover"])
    parser.add_argument("--private-dir", type=Path, default=Path.home() / ".jasync-lan")
    parser.add_argument("--host", default=deploy.HOST)
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--vault-name", help="non-sensitive label of an additional vault")
    selection.add_argument("--initial", action="store_true", help="explicitly select the initial deployment vault")
    parser.add_argument("--deployment-recovery-id", help="select a recovered initial credential when administering an additional vault")
    parser.add_argument("--vault", required=True, help="expected vault UUID")
    parser.add_argument("--confirm-vault", required=True, help="repeat the vault UUID")
    parser.add_argument("--operation", help="stable UUID for a disable operation")
    parser.add_argument("--recovery-id", help="new UUID naming a separate recovery credential")
    parser.add_argument("--resume", action="store_true", help="retry recovery using its existing credential file")
    args = parser.parse_args()
    if args.initial and args.deployment_recovery_id is not None:
        raise ValueError("initial vault access does not use a deployment recovery credential")
    if not UUID.fullmatch(args.vault) or args.confirm_vault != args.vault:
        raise ValueError("vault UUIDs must match")
    if args.action == "disable":
        if not args.operation or not UUID.fullmatch(args.operation) or args.recovery_id is not None or args.resume:
            raise ValueError("disable requires only a stable operation UUID")
    elif not args.recovery_id or not UUID.fullmatch(args.recovery_id) or args.operation is not None:
        raise ValueError("recover requires only a recovery UUID and optional resume")
    if sys.platform != "linux" or os.getuid() == 0:
        raise ValueError("run as the non-root deployment owner on Linux")
    requested = args.private_dir.absolute()
    private = requested.parent.resolve(strict=True) / requested.name
    os.environ.pop("JASYNC_DEPLOY_LOCK_FD", None)
    with deploy.deployment_lock():
        env = {k: v for k, v in os.environ.items() if not k.startswith("JASYNC_")}
        deploy.verify_local_docker(env)
        state = deploy.prepare(private, env, args.host, allow_create=False)
        deploy.verify_project_owner(private, env)
        deploy.verify_existing_volume(env)
        deployment_owner = deploy.read_owner(private)
        if deployment_owner is None:
            raise RuntimeError("deployment owner credential is missing")
        if args.initial:
            original = deployment_owner
        else:
            active_owner = deploy.read_initial_recovery_owner(private, args.deployment_recovery_id) if args.deployment_recovery_id is not None else deployment_owner
            deploy.verify_owner(active_owner, state)
            original = deploy.read_additional_owner(private, args.vault_name)
        if original["vault_id"] != args.vault or (not args.initial and original["vault_id"] == deployment_owner["vault_id"]):
            raise RuntimeError("selected label and confirmed vault do not match")
        compose = ["docker", "compose", "--env-file", str(private / "compose.env"), "-p", deploy.PROJECT, "-f", str(ROOT / "compose.yaml"), "-f", str(private / "compose.override.yaml")]
        admin = compose + ["run", "--rm", "--no-deps", "--entrypoint", "/jasync-admin"]
        if args.action == "disable":
            deploy.command(admin + ["migrate", "disable-vault", "-vault", args.vault, "-confirm-vault", args.vault, "-operation", args.operation], env=env)
            print("Disable operation confirmed; data and credential files were retained. This is not key rotation.")
            return
        path = deploy.initial_recovery_path(private, args.recovery_id) if args.initial else deploy.additional_recovery_path(private, args.vault_name, args.recovery_id)
        if not args.resume and (path.exists() or path.is_symlink()):
            raise RuntimeError("recovery credential exists; preserve it and review before resuming")
        if args.resume:
            if args.initial:
                deploy.read_initial_recovery_owner(private, args.recovery_id)
            else:
                deploy.read_additional_recovery_owner(private, args.vault_name, args.recovery_id)
        command = admin + ["--volume", str(path.parent) + ":/output", "migrate", "recover-vault", "-vault", args.vault, "-confirm-vault", args.vault, "-out", "/output/" + path.name]
        if args.resume:
            command.append("-resume")
        deploy.command(command, env=env)
        recovered = deploy.read_initial_recovery_owner(private, args.recovery_id) if args.initial else deploy.read_additional_recovery_owner(private, args.vault_name, args.recovery_id)
        deploy.verify_owner(recovered, state)
        print(f"Recovery credential saved privately: {path}")
        flag = "--deployment-recovery-id" if args.initial else "--recovery-id"
        print(f"Select this credential with {flag} {args.recovery_id}; the person still needs their recovery code.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.CalledProcessError) as error:
        print(f"jasync vault access: {type(error).__name__}; preserve all files and inspect the result before retrying", file=sys.stderr)
        sys.exit(1)
