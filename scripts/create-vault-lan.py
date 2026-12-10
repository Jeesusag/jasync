#!/usr/bin/env python3
"""Create an additional experimental vault without replacing existing credentials."""
import argparse
import importlib.util
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("jasync_deploy_create_vault", ROOT / "scripts/deploy-lan.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private-dir", type=Path, default=Path.home() / ".jasync-lan")
    parser.add_argument("--host", default=deploy.HOST)
    parser.add_argument("--deployment-recovery-id", help="select a recovered initial administrative credential")
    parser.add_argument("--name", required=True, help="non-sensitive operator label for the new vault")
    parser.add_argument("--resume", action="store_true", help="verify an existing credential after an uncertain creation; never create or replace it")
    args = parser.parse_args()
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
        owner = deploy.read_owner(private)
        if owner is None:
            raise RuntimeError("deployment owner credential is missing")
        if args.deployment_recovery_id is not None:
            owner = deploy.read_initial_recovery_owner(private, args.deployment_recovery_id)
        deploy.verify_owner(owner, state)
        path = deploy.additional_owner_path(private, args.name)
        if not args.resume:
            if path.exists() or path.is_symlink():
                raise RuntimeError("vault label already exists; preserve and inspect its credential before retrying")
            compose = ["docker", "compose", "--env-file", str(private / "compose.env"), "-p", deploy.PROJECT, "-f", str(ROOT / "compose.yaml"), "-f", str(private / "compose.override.yaml")]
            deploy.command(compose + ["run", "--rm", "--no-deps", "--entrypoint", "/jasync-admin", "--volume", str(path.parent) + ":/output", "migrate", "init", "-out", "/output/" + path.name], env=env)
        created = deploy.read_additional_owner(private, args.name)
        if created["vault_id"] == owner["vault_id"]:
            raise RuntimeError("created credential points to the existing deployment vault")
        deploy.verify_owner(created, state)
        print(f"Vault {'access verified' if args.resume else 'created'}. Label: {args.name}; vault identifier: {created['vault_id']}")
        if args.resume:
            print("The credential's device identifier has not been independently verified; inspect it before issuing invitations.")
        print(f"Administrative credential saved privately: {path}")
        print("Create the person's recovery key on their own device; do not share credentials in chat.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.CalledProcessError) as error:
        print(f"jasync vault: {type(error).__name__}; preserve any credential file and inspect the result before retrying", file=sys.stderr)
        sys.exit(1)
