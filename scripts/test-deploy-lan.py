#!/usr/bin/env python3
"""Exercise deploy twice with synthetic Docker data; never modifies host Nginx."""
import importlib.util
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("deploy_lan_smoke", ROOT / "scripts/deploy-lan.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
real_command = deploy.command


def command(args, **kwargs):
    if args[0] == "sudo":
        # Installation and reload are verified separately; never touch host Nginx.
        return subprocess.CompletedProcess(args, 0)
    return real_command(args, **kwargs)


def main():
    project = "jasync-lan-test-" + secrets.token_hex(5)
    env = {k: v for k, v in os.environ.items() if not k.startswith("JASYNC_")}
    with tempfile.TemporaryDirectory(prefix="jasync-deploy-test-") as tmp:
        private = Path(tmp).resolve() / "private"
        compose = ["docker", "compose", "--env-file", str(private / "compose.env"), "-p", project, "-f", str(ROOT / "compose.yaml"), "-f", str(private / "compose.override.yaml")]
        try:
            with mock.patch.object(deploy, "PROJECT", project), mock.patch.object(deploy, "command", side_effect=command), mock.patch.object(deploy, "verify_proxy"), mock.patch.object(deploy.sys, "platform", "linux"), mock.patch.object(deploy.sys, "argv", ["deploy-lan.py", "--private-dir", str(private)]):
                deploy.main()
                credential = private / "admin-output/owner.jasync-secret.json"
                original = credential.read_bytes()
                command(compose + ["exec", "-T", "db", "psql", "-U", "jasync", "-d", "jasync", "-v", "ON_ERROR_STOP=1", "-c", "INSERT INTO vaults(id) VALUES ('10000000-0000-4000-8000-000000000099')"], env=env, stdout=subprocess.DEVNULL)
                before = command(compose + ["ps", "-q", "db"], env=env, capture_output=True, text=True).stdout.strip()
                deploy.main()
                if credential.read_bytes() != original:
                    raise RuntimeError("existing owner credential was replaced")
                after = command(compose + ["ps", "-q", "db"], env=env, capture_output=True, text=True).stdout.strip()
                if not before or before != after:
                    raise RuntimeError("database container was recreated")
                count = command(compose + ["exec", "-T", "db", "psql", "-U", "jasync", "-d", "jasync", "-Atc", "SELECT count(*) FROM vaults WHERE id='10000000-0000-4000-8000-000000000099'"], env=env, capture_output=True, text=True).stdout.strip()
                if count != "1" or len(list((private / "backups").glob("*.dump"))) != 2:
                    raise RuntimeError("data or backups were not retained")
            print("Synthetic deployment and update preserved the database and backups; host Nginx was not modified.")
        finally:
            if (private / "compose.env").is_file():
                subprocess.run(compose + ["down", "--volumes", "--remove-orphans"], env=env, check=True)


if __name__ == "__main__":
    main()
