#!/usr/bin/env python3
"""Restore a PostgreSQL backup only into a newly created isolated database."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys

PROJECT = re.compile(r"[a-z0-9][a-z0-9_-]{0,62}\Z")
IDENTIFIER = re.compile(r"[a-z][a-z0-9_]{0,62}\Z")
TARGET = re.compile(r"jasync_restore_[a-z0-9_]{1,45}\Z")


def archive_identity(file_descriptor: int) -> tuple[int, int, int, int, int]:
    info = os.fstat(file_descriptor)
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def archive_digest(stream) -> bytes:
    stream.seek(0)
    digest = hashlib.sha256()
    while chunk := stream.read(1024 * 1024):
        digest.update(chunk)
    stream.seek(0)
    return digest.digest()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backup", required=True)
    parser.add_argument("--target-database", required=True)
    parser.add_argument("--project", default="jasync")
    parser.add_argument("--compose-file", default=str(Path(__file__).resolve().parent.parent / "compose.yaml"))
    parser.add_argument("--database-user", default="jasync")
    args = parser.parse_args()
    if not PROJECT.fullmatch(args.project) or not TARGET.fullmatch(args.target_database) or not IDENTIFIER.fullmatch(args.database_user):
        raise ValueError("invalid project, database user or restore database name")
    archive, compose = Path(os.path.abspath(args.backup)), Path(os.path.abspath(args.compose_file))
    if not archive.is_file() or not compose.is_file():
        raise ValueError("backup or Compose file is unavailable")
    prefix = ["docker", "compose", "-p", args.project, "-f", str(compose), "exec", "-T", "db"]
    # Use an unbuffered stream: subprocess receives the OS file descriptor,
    # whose offset must be rewound after validating the header.
    with archive.open("rb", buffering=0) as input_file:
        expected_identity = archive_identity(input_file.fileno())
        if input_file.read(5) != b"PGDMP":
            raise ValueError("invalid PostgreSQL archive")
        expected_digest = archive_digest(input_file)
        if archive_identity(input_file.fileno()) != expected_identity:
            raise RuntimeError("archive changed during initial hashing; no database was created")
        listed = subprocess.run(prefix + ["pg_restore", "--list"], stdin=input_file, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=False)
        if listed.returncode != 0:
            raise RuntimeError(f"archive inspection failed with exit status {listed.returncode}; no database was created")
        if archive_identity(input_file.fileno()) != expected_identity or archive_digest(input_file) != expected_digest or archive_identity(input_file.fileno()) != expected_identity:
            raise RuntimeError("archive changed during inspection; no database was created")
        input_file.seek(0)
        created = subprocess.run(prefix + ["createdb", "-U", args.database_user, "--template=template0", args.target_database], stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        if created.returncode != 0:
            raise RuntimeError(f"createdb failed with exit status {created.returncode}; no existing database was replaced")
        if archive_identity(input_file.fileno()) != expected_identity or archive_digest(input_file) != expected_digest or archive_identity(input_file.fileno()) != expected_identity:
            raise RuntimeError(f"archive changed before restore; new database {args.target_database} was left for inspection")
        restored = subprocess.run(prefix + ["pg_restore", "-U", args.database_user, "-d", args.target_database, "--no-owner", "--no-privileges", "--exit-on-error"], stdin=input_file, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        if restored.returncode != 0:
            raise RuntimeError(f"pg_restore failed with exit status {restored.returncode}; new database {args.target_database} was left for inspection")
        if archive_identity(input_file.fileno()) != expected_identity or archive_digest(input_file) != expected_digest or archive_identity(input_file.fileno()) != expected_identity:
            raise RuntimeError(f"archive changed during restore; new database {args.target_database} was left for inspection")
    print(f"Backup restored into separate database: {args.target_database}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError) as error:
        print(f"jasync restore: {error}", file=sys.stderr)
        sys.exit(1)
