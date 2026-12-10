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
    initial = os.fstat(fd)
    identity = (initial.st_dev, initial.st_ino)
    def same_file(path) -> bool:
        try:
            info = os.lstat(path)
        except FileNotFoundError:
            return False
        return (info.st_dev, info.st_ino) == identity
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
            info = os.fstat(check.fileno())
            if (info.st_dev, info.st_ino) != identity:
                raise RuntimeError("temporary archive was replaced; no backup was published")
            if check.read(5) != b"PGDMP":
                raise RuntimeError("invalid PostgreSQL archive")
            expected_hash = archive_hash(check)
            check.seek(0)
            listed = subprocess.run(["docker", "compose", "-p", args.project, "-f", str(compose), "exec", "-T", "db", "pg_restore", "--list"], stdin=check, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=False)
            if listed.returncode != 0:
                raise RuntimeError(f"archive inspection failed with exit status {listed.returncode}; no backup was published")
            if archive_hash(check) != expected_hash:
                raise RuntimeError("archive changed during inspection; no backup was published")
            if not same_file(temporary):
                raise RuntimeError("temporary archive was replaced; no backup was published")
            # Linking in the same directory fails if the destination exists.
            # Verify the link and bytes against the still-open inspected file;
            # if publication is ambiguous, leave the destination for review.
            os.link(temporary, destination)
            if not same_file(destination) or not same_file(temporary) or archive_hash(check) != expected_hash:
                raise RuntimeError("published archive could not be verified; preserve it for inspection and do not use it")
    finally:
        # Do not remove a different file substituted at the temporary path.
        if same_file(temporary):
            os.unlink(temporary)
    # Persist the new directory entry after removing the temporary name. If
    # this cannot be confirmed, retain the published archive for inspection.
    try:
        directory_fd = os.open(destination.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    except OSError as error:
        raise RuntimeError("backup was published but directory synchronization failed; preserve it for inspection") from error
    print(f"Backup created: {destination}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError) as error:
        print(f"jasync backup: {error}", file=sys.stderr)
        sys.exit(1)
