#!/usr/bin/env python3
"""Validate and preserve explicitly selected browser origins."""
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
from urllib.parse import urlsplit


def validate(origins):
    if not isinstance(origins, list) or len(origins) > 16:
        raise ValueError("invalid origins list")
    seen = set()
    for value in origins:
        if not isinstance(value, str) or not value or len(value) > 512 or any(c in value for c in "*?\\ \t\r\n,#"):
            raise ValueError("invalid origin")
        url = urlsplit(value)
        if url.scheme not in ("http", "https", "app", "capacitor") or not value.startswith(url.scheme + "://") or not url.netloc or url.netloc != url.netloc.lower() or url.netloc.endswith(":") or url.username is not None or url.password is not None or url.path or url.query or url.fragment or url.geturl() != value:
            raise ValueError("invalid origin")
        host = url.hostname
        if not host or host != host.lower():
            raise ValueError("invalid origin host")
        if ":" in host:
            if ipaddress.ip_address(host).version != 6 or not url.netloc.startswith("["):
                raise ValueError("invalid IPv6 origin")
        elif not re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?", host) or ".." in host:
            raise ValueError("invalid origin host")
        if url.port is not None and not 1 <= url.port <= 65535:
            raise ValueError("invalid origin port")
        if value in seen:
            raise ValueError("duplicate origin")
        seen.add(value)
    return list(origins)


def strict_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate origin state field")
        result[key] = value
    return result


def read(private: Path):
    path = private / "origins.json"
    if not path.exists() and not path.is_symlink():
        return []
    info = path.lstat()
    if path.is_symlink() or not path.is_file() or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 10000:
        raise RuntimeError("origin state permissions or size require review")
    value = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=strict_object)
    if not isinstance(value, dict) or set(value) != {"version", "origins"} or type(value["version"]) is not int or value["version"] != 1:
        raise ValueError("invalid origin state")
    return validate(value["origins"])


def write(private: Path, origins):
    desired = validate(origins)
    previous = read(private)
    if desired == previous:
        return
    history = private / "origins-history"
    history.mkdir(mode=0o700, exist_ok=True)
    info = history.lstat()
    if history.is_symlink() or not history.is_dir() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("origin history permissions require review")
    old_path = history / (secrets.token_hex(16) + ".json")
    fd = os.open(old_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as archive:
        json.dump({"version": 1, "origins": previous}, archive)
        archive.flush(); os.fsync(archive.fileno())
    dir_fd = os.open(history, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)
    fd, temp = tempfile.mkstemp(prefix=".origins-", dir=private)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            os.fchmod(output.fileno(), 0o600)
            json.dump({"version": 1, "origins": desired}, output)
            output.flush(); os.fsync(output.fileno())
        os.replace(temp, private / "origins.json")
        directory = os.open(private, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)
