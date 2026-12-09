#!/usr/bin/env python3
"""Create a restricted API role in a dedicated test Compose project."""
import argparse
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", required=True)
    parser.add_argument("--override", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--password-file", required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"jasync-[a-z0-9-]{1,48}", args.project):
        raise ValueError("invalid isolated project name")
    password = Path(args.password_file).read_text(encoding="ascii")
    if not re.fullmatch(r"[0-9a-f]{64}", password):
        raise ValueError("invalid private password file")
    prefix = ["docker", "compose", "--env-file", args.env_file, "-p", args.project, "-f", str(ROOT / "compose.yaml"), "-f", args.override, "exec", "-T", "db", "psql", "-U", "jasync", "-d", "jasync", "-v", "ON_ERROR_STOP=1"]
    check = subprocess.run(prefix + ["-Atc", "SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname='jasync_api'"], capture_output=True, check=False, timeout=30)
    if check.returncode != 0 or check.stdout.strip() not in (b"0", b"1"):
        raise RuntimeError("could not inspect the API role")
    if check.stdout.strip() == b"1":
        print("API role already exists; its password was not changed. Verify API readiness.")
        return
    # psql encrypts the password client-side with its supported mechanism.
    # Keep the transaction open until the password is set; on failure the
    # connection closes without committing the newly created role.
    sql = "BEGIN;\nCREATE ROLE jasync_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;\n\\password jasync_api\n" + password + "\n" + password + "\nCOMMIT;\n"
    result = subprocess.run(prefix, input=sql.encode(), capture_output=True, check=False, timeout=30)
    if result.returncode != 0:
        raise RuntimeError(f"role creation failed with psql exit status {result.returncode}; inspect the isolated database without exposing credentials")
    print("Restricted API role created.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        print(f"jasync role setup: {error}", file=sys.stderr)
        sys.exit(1)
