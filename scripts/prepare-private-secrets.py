#!/usr/bin/env python3
"""Prepare new private test credentials; never modify an existing directory."""
import argparse
import os
from pathlib import Path
import re
import secrets
import sys

SAFE_PATH = re.compile(r"/[A-Za-z0-9_./-]+\Z")


def write_new(path: Path, content: str) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(path, flags, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as output:
        output.write(content)
        output.flush()
        os.fsync(output.fileno())


def prepare(directory: Path, repository: Path) -> None:
    if os.getuid() == 0 or os.getgid() == 0:
        raise ValueError("run as a non-root user and group")
    raw = str(directory)
    if not directory.is_absolute() or not SAFE_PATH.fullmatch(raw):
        raise ValueError("use an absolute path without spaces or shell metacharacters")
    parent = directory.parent.resolve(strict=True)
    root = repository.resolve(strict=True)
    info = parent.stat()
    if info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise ValueError("the parent must be owned by the current user and not writable by others")
    if parent == root or root in parent.parents:
        raise ValueError("the private directory must be outside the repository")
    target = parent / directory.name
    if not SAFE_PATH.fullmatch(str(target)):
        raise ValueError("the resolved path must not contain spaces or shell metacharacters")
    # mkdir must fail for existing files, directories and symlinks. If any
    # later step fails, preserve partial results for explicit inspection.
    os.mkdir(target, 0o700)
    os.chmod(target, 0o700)
    os.mkdir(target / "admin-output", 0o700)
    pg_password, api_password = secrets.token_hex(32), secrets.token_hex(32)
    write_new(target / "postgres-password", pg_password)
    write_new(target / "api-password", api_password)
    write_new(target / "database-url", f"postgres://jasync:{pg_password}@db:5432/jasync?sslmode=disable")
    write_new(target / "api-database-url", f"postgres://jasync_api:{api_password}@db:5432/jasync?sslmode=disable")
    image = "jasync-private-" + secrets.token_hex(6) + ":local"
    write_new(target / "compose.env", f"JASYNC_PG_PASSWORD_FILE={target}/postgres-password\nJASYNC_DB_URL_FILE={target}/database-url\nJASYNC_API_DB_URL_FILE={target}/api-database-url\nJASYNC_API_DB_ROLE=jasync_api\nJASYNC_IMAGE={image}\n")
    uid, gid = os.getuid(), os.getgid()
    write_new(target / "compose.override.yaml", f'services:\n  migrate:\n    user: "{uid}:{gid}"\n  grant-api:\n    user: "{uid}:{gid}"\n  api:\n    user: "{uid}:{gid}"\n')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="new private directory outside the repository")
    args = parser.parse_args()
    prepare(args.directory, Path(__file__).resolve().parent.parent)
    print("Private test files prepared; no services were started.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        print(f"jasync setup: {error}; preserve any partial directory for inspection", file=sys.stderr)
        sys.exit(1)
