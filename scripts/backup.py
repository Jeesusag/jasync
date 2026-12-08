#!/usr/bin/env python3
"""Create a PostgreSQL custom-format backup without replacing an existing file."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

PROJECT = re.compile(r"[a-z0-9][a-z0-9_-]{0,62}\Z")
IDENTIFIER = re.compile(r"[a-z][a-z0-9_]{0,62}\Z")


def archive_hash(stream) -> bytes:
    stream.seek(0)
    digest = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(chunk)
    return digest.digest()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, help="new file in an existing private directory")
    parser.add_argument("--project", default="jasync")
    parser.add_argument("--compose-file", default=str(Path(__file__).resolve().parent.parent / "compose.yaml"))
    parser.add_argument("--database", default="jasync")
    parser.add_argument("--database-user", default="jasync")
    args = parser.parse_args()
    if not PROJECT.fullmatch(args.project) or not IDENTIFIER.fullmatch(args.database) or not IDENTIFIER.fullmatch(args.database_user):
        raise ValueError("invalid project or database identifier")
    destination = Path(os.path.abspath(args.output))
    if not destination.parent.is_dir() or os.path.lexists(destination):
        raise ValueError("backup directory is unavailable or destination already exists")
    compose = Path(os.path.abspath(args.compose_file))
    if not compose.is_file():
        raise ValueError("Compose file is unavailable")
    fd, temporary = tempfile.mkstemp(prefix=".jasync-partial-", dir=destination.parent)
    try:
        with os.fdopen(fd, "w+b") as output:
            result = subprocess.run(["docker", "compose", "-p", args.project, "-f", str(compose), "exec", "-T", "db", "pg_dump", "-U", args.database_user, "-d", args.database, "--format=custom", "--no-owner", "--no-privileges"], stdout=output, stderr=subprocess.PIPE, check=False)
            if result.returncode != 0:
                raise RuntimeError(f"pg_dump failed with exit status {result.returncode}; no backup was published")
            output.flush()
            os.fsync(output.fileno())
        # Validate the archive table of contents before publishing it. This
        # catches malformed/truncated metadata but is not a restore test.
        with open(temporary, "rb", buffering=0) as check:
            if check.read(5) != b"PGDMP":
                raise RuntimeError("invalid PostgreSQL archive")
            expected_hash = archive_hash(check)
            check.seek(0)
            listed = subprocess.run(["docker", "compose", "-p", args.project, "-f", str(compose), "exec", "-T", "db", "pg_restore", "--list"], stdin=check, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=False)
            if listed.returncode != 0:
                raise RuntimeError(f"archive inspection failed with exit status {listed.returncode}; no backup was published")
            if archive_hash(check) != expected_hash:
                raise RuntimeError("archive changed during inspection; no backup was published")
        # Linking in the same directory is atomic and fails if the destination
        # appears concurrently. It never follows or overwrites that destination.
        os.link(temporary, destination)
        print(f"Backup created: {destination}")
    finally:
        os.unlink(temporary)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError) as error:
        print(f"jasync backup: {error}", file=sys.stderr)
        sys.exit(1)
