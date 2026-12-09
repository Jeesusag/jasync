#!/usr/bin/env python3
"""Restore a backup into a new database in the Jasync LAN PostgreSQL instance."""
import argparse
import importlib.util
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("jasync_deploy_restore", ROOT / "scripts/deploy-lan.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backup", required=True, type=Path)
    parser.add_argument("--target-database", required=True)
    parser.add_argument("--private-dir", type=Path, default=Path.home() / ".jasync-lan")
    parser.add_argument("--host", default=deploy.HOST)
    args = parser.parse_args()
    if sys.platform != "linux" or os.getuid() == 0:
        raise ValueError("run as the non-root deployment owner on Linux")
    requested = args.private_dir.absolute()
    private = requested.parent.resolve(strict=True) / requested.name
    if not (private / "deployment.json").is_file():
        raise RuntimeError("deployment is not initialized; no database was created")
    os.environ.pop("JASYNC_DEPLOY_LOCK_FD", None)
    with deploy.deployment_lock():
        env = {k: v for k, v in os.environ.items() if not k.startswith("JASYNC_")}
        deploy.verify_local_docker(env)
        deploy.prepare(private, env, args.host, allow_create=False)
        deploy.verify_project_owner(private, env)
        deploy.verify_existing_volume(env)
        for line in (private / "compose.env").read_text(encoding="utf-8").splitlines():
            key, value = line.split("=", 1)
            env[key] = value
        deploy.command([sys.executable, str(ROOT / "scripts/restore-new-database.py"), "--project", deploy.PROJECT, "--backup", str(args.backup.absolute()), "--target-database", args.target_database], env=env)
        print("The active API and its database were not switched. Verify the restored database and recovery key separately.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.CalledProcessError) as error:
        print(f"jasync LAN restore: {error}; preserve any new database and inspect before retrying", file=sys.stderr)
        sys.exit(1)
