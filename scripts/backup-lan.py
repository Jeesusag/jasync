#!/usr/bin/env python3
"""Create a private backup of the isolated Jasync LAN deployment."""
import argparse
from datetime import datetime, timezone
import importlib.util
import os
from pathlib import Path
import secrets
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("jasync_deploy_backup", ROOT / "scripts/deploy-lan.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private-dir", type=Path, default=Path.home() / ".jasync-lan")
    parser.add_argument("--host", default=deploy.HOST)
    args = parser.parse_args()
    if sys.platform != "linux" or os.getuid() == 0:
        raise ValueError("run as the non-root deployment owner on Linux")
    requested = args.private_dir.absolute()
    private = requested.parent.resolve(strict=True) / requested.name
    if not (private / "deployment.json").is_file():
        raise RuntimeError("deployment is not initialized; no backup was created")
    os.environ.pop("JASYNC_DEPLOY_LOCK_FD", None)
    with deploy.deployment_lock():
        env = {k: v for k, v in os.environ.items() if not k.startswith("JASYNC_")}
        deploy.verify_local_docker(env)
        deploy.prepare(private, env, args.host)
        deploy.verify_project_owner(private, env)
        deploy.verify_existing_volume(env)
        directory = private / "backups"
        info = directory.lstat()
        if directory.is_symlink() or not directory.is_dir() or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise RuntimeError("backup directory ownership or permissions require review")
        for line in (private / "compose.env").read_text(encoding="utf-8").splitlines():
            key, value = line.split("=", 1)
            env[key] = value
        name = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ-") + secrets.token_hex(4) + ".dump"
        deploy.command([sys.executable, str(ROOT / "scripts/backup.py"), "--project", deploy.PROJECT, "--output", str(directory / name)], env=env)
        print("Keep a protected external copy and verify restoration with the separate recovery key.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.CalledProcessError) as error:
        print(f"jasync LAN backup: {error}; inspect before retrying", file=sys.stderr)
        sys.exit(1)
