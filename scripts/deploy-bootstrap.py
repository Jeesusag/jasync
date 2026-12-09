#!/usr/bin/env python3
"""Lock, update a clean checkout and run the freshly updated deployment."""
import importlib.util
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("jasync_deploy_bootstrap", ROOT / "scripts/deploy-lan.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


def main():
    if sys.platform != "linux" or os.getuid() == 0:
        raise ValueError("run as the non-root deployment owner on Linux")
    # Never accept a caller-supplied descriptor when starting an update.
    env = dict(os.environ)
    env.pop("JASYNC_DEPLOY_LOCK_FD", None)
    os.environ.pop("JASYNC_DEPLOY_LOCK_FD", None)
    with deploy.deployment_lock() as fd:
        branch = subprocess.run(["git", "branch", "--show-current"], cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()
        if branch != "main":
            raise RuntimeError("expected the main branch; no update was made")
        status = subprocess.run(["git", "status", "--porcelain"], cwd=ROOT, capture_output=True, text=True, check=True).stdout
        if status:
            raise RuntimeError("working tree has changes; preserve and review them before updating")
        subprocess.run(["git", "pull", "--ff-only", "origin", "main"], cwd=ROOT, check=True)
        os.set_inheritable(fd, True)
        env["JASYNC_DEPLOY_LOCK_FD"] = str(fd)
        os.execve(sys.executable, [sys.executable, str(ROOT / "scripts/deploy-lan.py"), *sys.argv[1:]], env)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"jasync update: {error}; no forced update was attempted", file=sys.stderr)
        sys.exit(1)
